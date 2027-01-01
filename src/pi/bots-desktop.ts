import { dialog, type BrowserWindow } from 'electron';
import { basename, dirname, extname, join } from 'node:path';
import { realpathSync, writeFileSync } from 'node:fs';
import { regularText } from './companion-work-artifact';
import type { PiHost } from './host';
import type { BotAction } from './bots-contract';
import { BotsService, publicError, type BotRuntime } from './bots-service';
import { contextBinding } from './context-binding';
import { BotWorker } from './bots-worker';

const extensions=['txt','md','csv','json'];

export function attachBots(host:PiHost, window:()=>BrowserWindow|undefined, available:()=>boolean,
  resolveVisuals?: BotRuntime['resolveVisuals']) {
  function main(parent = window()) {
    if (!parent || parent!==window() || parent.isDestroyed() || !available()) throw Error('请回到已解锁的主窗口。');
    return parent;
  }
  function outside(path:string) {
    const actual=realpathSync.native(path);
    if (actual===host.root || actual.startsWith(host.root+'/')) throw Error('请选择应用资料目录以外的位置。');
  }
  const refresh=()=>{
    const current=window();
    if (available() && current && !current.isDestroyed() && !current.webContents.isDestroyed())
      current.webContents.send('pi:botsChanged');
  };
  const service = new BotsService({
    db:host.catalog.db,root:host.root,worker:new BotWorker(host),available,resolveVisuals,
    profileKey(id) {
      const profile=host.config.get().profiles.find(p=>p.id===id);
      const key=profile && contextBinding(profile);
      if (!profile || !key) throw Error('接收模型已变化。');
      return JSON.stringify([id,key.model,key.service,profile.accountId]);
    },
    changed:refresh,
    async pick(){
      const parent=main();
      const selected=await dialog.showOpenDialog(parent,{
        title:'选择参考资料',properties:['openFile','multiSelections'],filters:[{name:'文本资料',extensions}]
      });
      main(parent);
      if (selected.canceled) return [];
      if (selected.filePaths.length>5) throw Error('最多选择 5 份资料。');
      const names=new Set<string>();
      return selected.filePaths.map(path=>{
        const name=basename(path);
        if (!extensions.includes(extname(path).slice(1).toLowerCase())) throw Error('请选择文本、Markdown、CSV 或 JSON 文件。');
        if (names.has(name)) throw Error('请为同名资料分别命名。');
        names.add(name);
        outside(path);
        const text=regularText(path,32_000);
        if (!text.trim() || /[\0\ufffd]/.test(text)) throw Error('请选择非空的 UTF-8 文本资料。');
        return {name,text};
      });
    },
    async exportFile(file,read) {
      const parent=main();
      const saved=await dialog.showSaveDialog(parent,{
        title:'另存群文件',defaultPath:file.name,filters:[{name:file.format.toUpperCase(),extensions:[file.format]}]
      });
      main(parent);
      if (saved.canceled || !saved.filePath) return false;
      const folder=realpathSync.native(dirname(saved.filePath));
      outside(folder);
      if(extname(saved.filePath).toLowerCase()!=='.'+file.format) throw Error('请保留原文件格式。');
      try {
        writeFileSync(join(folder,basename(saved.filePath)),read(),{mode:0o600,flag:'wx'});
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code==='EEXIST') throw Error('已有同名文件，请换个名字另存。');
        throw e;
      }
      return true;
    },
  });
  host.botUserMemory = entry => service.userMemory(entry);
  return {
    refresh,
    visualSource: service.visualSource.bind(service),
    async handle(action: BotAction) {
      try { main();return await service.act(action); }
      catch(error) { throw Error(publicError(error)); }
    },
    interrupt(profiles?:readonly string[]) {
      try { service.interrupt(profiles); } catch { console.warn('Bots 暂停状态未能保存。'); }
    },
    close:()=>service.close(),
  };
}
