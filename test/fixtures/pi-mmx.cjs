#!/usr/bin/env node
// Local, deterministic public CLI stand-in. It stores no API keys, prompts or browser details.
'use strict'
const fs=require('node:fs'),path=require('node:path')
const base=__dirname
const action=process.argv.slice(2)
const cmd=action.slice(0,2).join(' ')
const flag=k=>action.find(v=>v.startsWith(k+'='))?.split('=')[1]||action[action.indexOf(k)+1]
const cfg=process.env.MMX_CONFIG_DIR
const opts=JSON.parse(fs.readFileSync(path.join(base,'scenario.json'),'utf8'))
function send(v,c=0){process.stdout.write(JSON.stringify(v));process.exitCode=c}
function fail(c){send({error:{code:c,message:'local simulation'}},c)}
function main(){
 if(process.env.MINIMAX_API_KEY||action.includes('--api-key')||action.includes('--base-url')||action.includes('--message')||!cfg||!path.isAbsolute(cfg))return fail(2)
 const region=flag('--region')
 const receipt={operation:action[0]==='--version'?'version':cmd,region:region==='global'||region==='cn'?region:null,tty:!!(process.stdout.isTTY&&process.stdin.isTTY),input:'none'}
 const stamp=path.join(cfg,'fixture-active')
 if(action[0]==='--version')return console.log('mmx '+(opts.version||'1.0.16'))
 if(!['auth login','auth logout','auth status','quota show','text chat'].includes(cmd))return fail(2)
 if(cmd==='text chat'){
  if(flag('--messages-file')!=='-'||flag('--output')!=='json')return fail(2)
  const history=JSON.parse(fs.readFileSync('/dev/stdin','utf8'))
  receipt.input='stdin';receipt.model=flag('--model');receipt.roles=history.map(h=>h.role);receipt.tools=action.filter(k=>k==='--tool').length
 }
 fs.appendFileSync(path.join(base,'calls.jsonl'),JSON.stringify(receipt)+'\n')
 if(cmd==='auth login'){
  if(!receipt.tty||!action.includes('--recommend')||!receipt.region)return fail(2)
  if(opts.cancel)return fail(3)
  if(opts.stall){setTimeout(()=>process.exit(3),30000);return}
  if(opts.delay){process.stdout.write('Code: '+require('node:crypto').randomBytes(4).toString('hex')+'\r\n');setTimeout(()=>{},opts.delay)}
  fs.mkdirSync(cfg,{recursive:true})
  fs.writeFileSync(stamp,JSON.stringify({region,id:opts.id||'fixture'}))
  return
 }
 if(cmd==='auth logout'){if(action.includes('--yes'))fs.rmSync(stamp,{force:true});return send({status:'done'})}
 if(!fs.existsSync(stamp)||opts.expired)return fail(3)
 const state=JSON.parse(fs.readFileSync(stamp))
 if(cmd==='auth status')return send({method:opts.method||'oauth',source:'config.json',account:state.id,token_expires:Date.now()+3600000,...opts.status})
 if(cmd==='quota show'){
  if(opts.quotaError)return fail(opts.quotaError)
  return send(opts.quota||{base_resp:{status_code:0},model_remains:[{model_name:'MiniMax-M4',current_interval_total_count:50,current_interval_usage_count:4}]})
 }
 if(opts.chatError)return fail(opts.chatError)
 send({id:'synthetic',model:flag('--model'),role:'assistant',type:'message',content:[{type:'text',text:'合成回执'}],stop_reason:'end_turn',...opts.missing?{}:{usage:{input_tokens:40,cache_creation_input_tokens:10,cache_read_input_tokens:50,output_tokens:8}}})
}
try{main()}catch{fail(1)}
