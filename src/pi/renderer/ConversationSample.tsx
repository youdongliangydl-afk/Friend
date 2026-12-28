import type { CSSProperties } from 'react';
import type { Palette } from './appearance-palettes';
import './appearance-sample.css';

export function ConversationSample({ palette, period }: { palette?: Palette; period?: string }) {
  const colors =
    palette &&
    (Object.fromEntries(
      Object.entries(palette).map(([name, value]) => ['--pi-' + name, value]),
    ) as CSSProperties);
  return (
    <div className="settings-chat-sample" style={colors} aria-label={period && period + '配色预览'}>
      {period && <small>{period}预览</small>}
      <div>资料准备好了吗？</div>
      <span>已整理好，可以查看了。</span>
      <div>
        继续追问… <b aria-hidden="true">↑</b>
      </div>
    </div>
  );
}
