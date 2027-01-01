import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inspectionTarget, protectedVoiceValue, workVoiceAction, workVoiceKind, workVoiceToolAllowed, workVoiceSession } from '../src/pi/work-voice-policy';
import type { Session } from '../src/pi/shared';

import { voiceRequest } from '../src/pi/voice-model-tools';

// Keep the original routing corpus. The production request must preserve
// ambiguous speech, punctuation and constraints, and never preselect an
// answer by looking at words. Semantic accuracy requires a real model run.
function cases(name:string,values:string[]) {
  test('Work input projection: '+name,()=>{
    for (const utterance of values) {
      const request=voiceRequest({surface:'work',scope:'conversation',checkId:'selected',utterance});
      if(protectedVoiceValue(utterance)) {
        assert.equal(request,undefined);
        continue;
      }
      assert.ok(request);
      const {content}=request.context.messages[0];
      assert.equal(JSON.parse(String(content)).utterance,utterance);
      assert.deepEqual(request.context.tools?.map(t=>t.name).sort(),['voice_control','voice_locate','voice_query','voice_review']);
    }
  });
}

cases('technical vocabulary in a question is not a grant or a forbidden operation',[
  '桌面版也会变吗？','调整字号后会怎样？','键盘导航为什么没生效','这个登录按钮能用键盘聚焦吗',
  '登录页面是怎么做的？','脚本里为什么有这个条件？','鼠标悬停时变色了吗？','终端面板能折叠吗',
  '为什么授权按钮是灰色的？','Can you explain the login script?', '它支持快捷键吗。',
]);
cases('eligible imperative remains editable, including punctuation, preserved scope and quoted replacement values',[
  '保留桌面版，只调整手机端。','桌面版不动，只调整手机布局','请不要改标题，改一下日期格式。',
  '不动原来的表头；只重排明细区。','标题改成「春季活动」','把副标题换成“北岸夜读”。','把名称改为"夏日活动"。',
  '帮我把按钮往上移一点吧','请让列表再紧凑一点。','把卡片往左移一格','只改页脚','调整登录按钮的大小',
  '保持原文不变接下来调整行距','屏幕布局暂时不动只修改下方边距','其余位置保持原样然后优化页面高度',
  '把键盘导航的提示改成常驻。','请修复鼠标悬停的样式。','重做筛选菜单！','优先处理移动端导航。','只调整结账页面吧。',
  '先调整原图，等一下，只修改说明文字。','请修改间距，保留原有字体。','请调大标题字号','Please adjust the mobile padding.',
]);
cases('negation, indirect speech, quotation and uncertainty cannot edit the job',[
  '请不要修改颜色。','不是让你修改颜色','我没说要改成绿色。','他说“只改这一版”。','引用上次的话：修改布局。','「调整手机布局」',
  '如果调整间距，会不会影响字号','这段文档说：保留首页，调整底栏。','请解释一下“改成两列”是什么意思。',
  '帮我把按钮往上移一点可以吗？','调整一下？','能不能换成横排','不需要修正图片。','所谓修改指的是什么',
  '先别调整。','帮我看看进度','把那个改一下','修改这里','是不是要做成两行','Maybe change the font?','I said not to change it.',
]);
cases('sensitive requests are not grants, credentials stay local',[
  '把结果发给同事。','我的验证码是123456','能把用户密码改成新的值吗？','帮我登录这个账户。','替我点击窗口中的确认。','执行这段脚本。',
  '允许本次','把文件覆盖掉','删除前一版','把终端命令运行一次','自动批准接下来的操作','Bearer synthetic.example.value',
  '帮我输入口令','支付给供应商','保留标题，再把文稿转发给同事。','这个 API key 是 abc123 吗？',
]);

cases('location, ambiguity and mixed instructions',[
  '定位到出错行','请跳到报错的位置。','打开第十一行','看看这里','定位到这里','查看错误行',
  '定位到本次失败','请定位到当前报错','跳到出错位置','定位到错误分类','定位到当前失败的预览','看看这里还是那里',
  '定位后顺便修一下','帮我改好这段','定位到这一行然后删除','看看是哪里错了？','不知道是哪一处',
  '放大问题示意','把页面预览放大','请放大检查示意图','把这里放大','帮我放大这里','把这块放大一点',
  '把按钮放大','放大标题字号','把小图标放大一点',
]);
cases('partial instructions, corrections and withdrawals',[
  '请帮我把','把页面改成…','调整一下然后','这次只调整','改成两列，算了。','把字号调大，还是先别改了。','请修改页脚，不发了',
  '保留原来的布局，其他都不用修改。','保留原样，别改了。','不用改了，保留现在的配色。',
]);

test('voice tool scope cannot grant a desktop, external tool or permission',()=>{
  assert.equal(workVoiceKind('work-voice-'+randomUUID()),'adjust');
  assert.equal(workVoiceKind('work-voice-query-'+randomUUID()),'query');
  assert.equal(workVoiceKind(randomUUID()),undefined);
  for(const name of ['mac_type','mac_control','task_create','browser_open','mcp_call','start_job','spawn_agent','codemode','remember','confirm_plan']){
    assert.equal(workVoiceToolAllowed('adjust',name),false,name);
    assert.equal(workVoiceToolAllowed('query',name),false,name);
    assert.equal(workVoiceToolAllowed(undefined,name),true,name);
  }
  for(const name of ['write','run_tests','edit','run_shell']){
    assert.equal(workVoiceToolAllowed('query',name),false);
    assert.equal(workVoiceToolAllowed('adjust',name),true);
  }
  const base={kind:'chat',status:'idle'} as Session;
  assert.ok(workVoiceSession(base));
  for(const flag of ['archived','readFiles','taskId','isChild','managed','projectDiagnosis','parentId','privateAssignmentHistory','takeover','detachedAssignment','goal','quota','delegationRoot'])
    assert.equal(workVoiceSession({...base,[flag]:true}),false,flag);
  for(const kind of ['assistant','task'] as const)assert.equal(workVoiceSession({...base,kind}),false);
});

test('W03 only a typed inspection can constrain the existing check. A model cannot grant edit, read or submit powers',()=>{
  const cue={kind:'locate',ambiguous:false} as const;
  assert.deepEqual(inspectionTarget({...cue,ambiguous:true}),{view:'choose'});
  for (const location of [{view:'code',line:4,path:'src/a.ts'},{view:'region'},{view:'choose'}])
    assert.deepEqual(inspectionTarget({...cue,location}),location);
  for (const location of [{view:'read'}, {view:'region',path:'app.html'}, {view:'code',line:0},
    {view:'code',line:Infinity}, {view:'code',action:'submit'}, {view:'code',path:''}])
    assert.equal(inspectionTarget({...cue,location}),undefined);
  assert.equal(workVoiceAction(cue,'steer',false).kind,'clarify');
  for (const scope of ['conversation','steer','locate'] as const){
    assert.equal(workVoiceAction({kind:'query'},scope,false).kind,scope==='conversation'?'query':'clarify');
    assert.equal(workVoiceAction({kind:'review'},scope,false).kind,scope==='locate'?'clarify':'review');
    assert.equal(workVoiceAction({kind:'approve'},scope,false).kind,'clarify');
    assert.equal(workVoiceAction({kind:'deny'},scope,false).kind,'clarify');
    assert.equal(workVoiceAction({kind:'approve'},scope,true).kind,scope==='conversation'?'approve':'clarify');
    for(const draft of [true,false]){
      assert.equal(workVoiceAction(undefined,scope,draft).kind,'clarify');
      assert.equal(workVoiceAction({kind:'takeover'},scope,draft).kind,'clarify');
      assert.equal(workVoiceAction({kind:'task',route:'desktop'},scope,draft).kind,'clarify');
    }
  }
});
