import { render } from 'preact';
import { html } from 'htm/preact';
import { Popup } from '../ui/popup';

render(html`<${Popup} />`, document.getElementById('app')!);
