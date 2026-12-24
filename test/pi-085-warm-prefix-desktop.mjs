// Same project and mode, different session/time and input. Only identical
// request bytes are tested here. A scripted provider cannot measure cache hits.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, isolatedApp, eventually, lastUser } from './pi-desktop-fixture.mjs';

const server = await fixture((body) => '收到 ' + lastUser(body));
const client = await isolatedApp(server, process.argv[2], { hidden: true });
try {
  const { app, page } = await client.launch();
  const act = (a) => page.evaluate((action) => window.friendPi.act(action), a);
  await page.getByRole('textbox', { name: '输入消息', exact: true }).first().waitFor();
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, client.workspace);
  await act({ type: 'settings', patch: { desktop: { nextSentence: false, nextStepCard: false } } });
  for (const mode of ['standard', 'ptc']) {
    const rows = [];
    for (let i = 0; i < 2; i++) {
      const { id } = await act({ type: 'new', choose: true, title: mode + ' ' + i });
      await act({ type: 'agentMode', op: 'switch', id, mode });
      const text = '缓存测试 ' + mode + ' ' + i;
      await act({ type: 'send', id, text, mode: 'followUp' });
      const v = await eventually(async () => {
        const view = await page.evaluate((sid) => window.friendPi.view(sid), id);
        return view.session.status === 'idle' && view.messages.at(-1)?.text === '收到 ' + text && view;
      }, '未收到回答');
      const req = server.requests.find((r) => lastUser(r.body) === text);
      const { messages, tools } = req.body;
      assert(messages[0].content.includes(client.workspace));
      assert(v.messages.filter((m) => m.role === 'user').length === 1);
      rows.push({ tools, system: messages[0], created: v.session.created });
      if (i === 0) await delay(1100);
    }
    assert.deepEqual(rows[0].tools, rows[1].tools);
    const sameHour =
      new Date(rows[0].created).toString().slice(0, 18) === new Date(rows[1].created).toString().slice(0, 18);
    if (sameHour) assert.deepEqual(rows[0].system, rows[1].system);
    else
      assert.equal(
        rows[0].system.content.split('会话开始时段')[0],
        rows[1].system.content.split('会话开始时段')[0],
      );
    console.log(
      'PASS',
      mode,
      'sameHour',
      sameHour,
      'tool chars',
      JSON.stringify(rows[0].tools).length,
      'system chars',
      rows[0].system.content.length,
    );
  }
  assert.deepEqual(server.errors, []);
} finally {
  await client.close();
  await server.close();
}
