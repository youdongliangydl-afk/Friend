import { Icon } from '../../renderer/Icons';
import { desktopDraft } from '../freefall-intent';
import './computer-pause.css';

/** The host supplies the pause state. The draft stays in the composer and
 * never goes to an app lookup, an authorization endpoint or the model. */
export function ComputerPauseHint({ draft, open }: { draft: string; open: () => void }) {
  if (!desktopDraft(draft)) return null;
  return <div className="ff-pause-hint" role="status">
    <strong><span aria-hidden="true">Ⅱ</span> 电脑操作已暂停</strong>
    <span>仍可发送问题</span>
    <button type="button" onClick={open}>查看设置<Icon name="forward" size={15}/></button>
  </div>;
}
