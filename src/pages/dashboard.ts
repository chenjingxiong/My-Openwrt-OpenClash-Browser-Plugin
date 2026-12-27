import { render } from 'preact';
import { html } from 'htm/preact';
import { Dashboard } from '../ui/dashboard';

render(html`<${Dashboard} />`, document.getElementById('app')!);
