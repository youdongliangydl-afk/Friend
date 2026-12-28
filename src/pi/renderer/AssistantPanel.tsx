import { clearMaterialStars } from './matter-materials';
import './assistant-panel.css';
import './matter-tiles.css';
import './bunny-cards.css';

// Keep the existing reset entry point for upgraded profiles. All reading now lives in MatterRail.
export function clearAssistantDesk() {
  clearMaterialStars(window.localStorage);
}
