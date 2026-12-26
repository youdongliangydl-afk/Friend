// Run the approved R1–R5 scenarios serially on the built development client or the
// explicitly selected candidate. Results never overwrite an earlier acceptance run.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256, verifySource } from '../scripts/pi-runtime.mjs';

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const executable = process.argv[2] && realpathSync(process.argv[2]);
if (process.argv.length > 3) throw Error('Usage: node test/pi-evolution-desktop.mjs [candidate executable]');
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const digest = (path) => sha256(readFileSync(path));
function hashTree(dir) {
  const files = readdirSync(dir,{withFileTypes:true,recursive:true}).map((entry)=>{
    assert.ok(!entry.isSymbolicLink(),'Evidence may not include a link outside the test directory');
    return entry.isFile() && relative(dir,join(entry.parentPath,entry.name));
  }).filter(Boolean).sort();
  return Object.fromEntries(files.map((file)=>[file,digest(join(dir,file))]));
}
const target = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(root, 'dist-pi');
const build = read(join(target, 'build-info.json'));
await verifySource(root, build);
if (executable) {
  assert.equal(basename(executable), build.productName);
  assert.match(build.productName,/^Friend-Pi-[a-z0-9-]+$/);
  assert.equal(read(join(root, 'dist-pi/build-info.json')).sourceSha256,build.sourceSha256,
    'The candidate and the development build must come from the same source.');
}
const verifyBuild = async () => {
  await verifySource(root,build);
  for (const [file,expected] of Object.entries(build.files))
    assert.equal(sha256(readFileSync(join(target,file))),expected,'Build changed: '+file);
};
await verifyBuild();
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(root,'output','evolution-' + Date.now()));
const suite = join(out,'evolution');
if (existsSync(suite)) throw Error('Use an empty output location to preserve previous evidence.');
mkdirSync(suite,{recursive:true,mode:0o700});

const scenarios = [
  ['ordinary','083-ordinary'],
  ['personal-work-modes','personal-work-modes'],
  ['personal-mode-regression','local-workbench'],
  ['project-execution-work','project-execution-work'],
  ['joint-delivery','delivery-workflow'],
  ['joint-delivery-priority','delivery-workflow','--priority'],
  ['joint-delivery-feature','delivery-workflow','--feature'],
  ['joint-delivery-ambiguous','delivery-workflow','--ambiguous'],
  ['joint-delivery-conflict','delivery-workflow','--conflict'],
  ['joint-delivery-restart-sent','delivery-workflow','--restart-sent'],
  ['joint-delivery-restart-adopted','delivery-workflow','--restart-adopted'],
  ['delivery-edit','delivery-edit'],
  ['delivery-quiet-repair','delivery-repair'],
  ['delivery-failure','delivery-repair','--terminal-failure'],
  ['review-continuation','review-continuation'],
  ['delivery-recheck','delivery-repair','--late-change'],
  ['personal-decisions','personal-decisions'],
  ['personal-project-question','personal-project-question'],
  ['personal-project-question-restart','personal-project-question','--restart'],
  ['personal-temporary-question-restart','personal-project-question','--temporary','--restart'],
  ['multiple-project-decisions','multiple-project-decisions'],
  ['existing-matter-resume','existing-matter-resume'],
  ['existing-matter-observation','existing-matter-resume','--observe'],
  ['existing-matter-named','existing-matter-resume','--named'],
  ['project-followup','project-followup'],
  ['project-handoff','project-handoff'],
  ['project-handoff-interruption','handoff-interruption'],
  ['project-candidate','project-candidate'],
  ['mac-delivery','mac-delivery'],
  ['personal-collaboration','personal-collaboration'],
  ['draft-project-reference','draft-project-reference'],
  ['project-document-read','project-document-read'],
  ['durable-protection','durable-protection'],
  ['durable-draft','durable-draft'],
  ['durable-effect','durable-effect'],
];
function fixtureHashes() {
  const tests = new Set(['evolution','desktop-fixture','delivery-samples',...scenarios.map(([,s])=>s+'-desktop')]);
  return {
    ...Object.fromEntries([...tests].map((name)=>{
      const file = 'test/pi-'+(name==='evolution' ? 'evolution-desktop' : name)+'.mjs';
      return [file,digest(join(root,file))];
    })),
    'test/fixtures/friend-delivery': hashTree(join(root,'test/fixtures/friend-delivery')),
  };
}
const audit = {
  passed:false, startedAt:new Date().toISOString(), platform:process.platform, arch:process.arch, node:process.version,
  sourceSha256:build.sourceSha256,product:build.productName,executable:executable ?? 'development',
  fixtureModel:true,liveModel:false,realInputPosting:false,realDelivery:false,planned:scenarios.length,
  fixtureHashes:fixtureHashes(), checks:[], passedGroups:0,
};
const persist = () => writeFileSync(join(suite,'suite.json'),JSON.stringify(audit,null,2)+'\n');
persist();
for (const [name,script,...flags] of scenarios) {
  const file = join('test','pi-'+script+'-desktop.mjs');
  const log = join(suite,name+'.log');
  const record = {name,file,flags,passed:false,start:new Date().toISOString(),scriptSha256:sha256(readFileSync(join(root,file)))};
  audit.checks.push(record);
  const output = createWriteStream(log,{mode:0o600,flags:'wx'});
  const env = {...process.env,FRIEND_PI_TEST_OUTPUT:suite};
  // An inherited test setting must not silently change the client being evaluated.
  if (executable) env.FRIEND_TEST_CANDIDATE=executable;
  else delete env.FRIEND_TEST_CANDIDATE;
  try {
    await new Promise((done,fail)=>{
      const child=spawn(process.execPath,[file,...flags],{cwd:root,env,stdio:['ignore','pipe','pipe']});
      child.stdout.pipe(output,{end:false});
      child.stderr.pipe(output,{end:false});
      child.once('error',fail);
      child.once('close',(code,signal)=>{
        record.exitCode=code;
        record.signal=signal;
        output.end(done);
      });
    });
    const path=join(suite,name,name==='personal-mode-regression'?'personal-mode-regression.json':'result.json');
    const result=read(path);
    record.result=relative(suite,path);
    record.resultSha256=sha256(readFileSync(path));
    record.scenes=result.checks ?? [];
    record.launches=readFileSync(log,'utf8').split('\n').filter((line)=>line.startsWith('{"electronLaunch":'))
      .map((line)=>JSON.parse(line));
    if (executable) {
      assert.ok(record.launches.length>0,'missing signed client launch receipt');
      for (const item of record.launches) {
        assert.equal(item.electronLaunch.packaged,true);
        assert.equal(item.isolated,true);
        assert.equal(realpathSync(item.electronLaunch.executable),executable);
      }
    }
    if (result.source || result.sourceSha256) assert.equal(result.source ?? result.sourceSha256,build.sourceSha256);
    assert.equal(record.exitCode,0,result.error || 'check process did not exit successfully');
    assert.equal(result.passed,true,result.error || 'result did not pass');
    assert.deepEqual(result.errors ?? result.pageErrors ?? [],[]);
    record.files=hashTree(join(suite,name));
    for (const f of result.screens ?? result.screenshots ?? [])
      assert.ok(Object.hasOwn(record.files,f),'missing evidence '+f);
    record.passed=true;
    audit.passedGroups++;
  } catch(error) {
    record.error=String(error.stack??error).slice(0,1500);
    process.exitCode=1;
  }
  record.logSha256=digest(log);
  record.finish=new Date().toISOString();
  persist();
  console.log(name,record.passed?'PASS':'FAIL',record.error?.slice(0,180) ?? '');
}
await verifyBuild();
assert.deepEqual(fixtureHashes(),audit.fixtureHashes,'Scenario definitions changed during desktop validation.');
audit.passed=audit.passedGroups===audit.planned;
audit.finishedAt=new Date().toISOString();
persist();
console.log('Desktop scenarios',audit.passedGroups+'/'+audit.planned,join(suite,'suite.json'));
