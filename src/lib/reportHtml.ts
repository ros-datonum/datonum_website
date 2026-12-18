// Markup of the workflow map, the node list and the hotspot cards. Shared by the scan block on the home page and the portal's
// full report, so both render one way. Every workflow or node name goes through esc(): names come from uploaded files.
import { iconSvg } from './icons';
import { hotspotCards, nodeList, type Entry, type MapLayout } from './scanView';

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * The scaled map: wires and node tiles. `lock` is badge markup placed on hotspot tiles (the scan block's lock), or ''.
 * Each label is held to its slot (`labelW`) and cut with an ellipsis; the full name stays in the text and in `title`.
 */
export function mapMarkup(m: MapLayout, scale: number, lock = ''): string {
  return `
      <div class="map-size" style="width:${Math.ceil(m.width * scale)}px;height:${Math.ceil(m.height * scale)}px">
        <div class="map-canvas" style="width:${m.width}px;height:${m.height}px;transform:scale(${scale})">
          <svg width="${m.width}" height="${m.height}" viewBox="0 0 ${m.width} ${m.height}" class="wires">
            <g fill="none" stroke-width="2.5" stroke-linecap="round">${m.edges.map((x) =>
              `<path d="${x.d}" class="${x.hot ? 'w-hot' : 'w-cold'}"${x.dashed ? ' stroke-dasharray="1 6"' : ''}></path>`).join('')}</g>
          </svg>
          ${m.nodes.map((n) => `
            <div class="m-node" style="left:${n.x}px;top:${n.y}px;width:${n.w}px">
              <div class="m-tile${n.hot ? ' hot' : ''}${n.wide ? ' wide' : ''}">${iconSvg(n.icon, 24)}${n.wide ? `<span class="m-wide" title="${esc(n.label)}">${esc(n.label)}</span>` : ''}${n.hot ? lock : ''}</div>
              ${n.wide ? '' : `<span class="m-label" title="${esc(n.label)}" style="max-width:${n.labelW}px">${esc(n.label)}</span>`}
            </div>`).join('')}
        </div>
      </div>`;
}

/** The node list (read by screen readers on desktop, shown on phones). */
export function nodeListMarkup(e: Entry): string {
  return `<ul class="nodes" data-testid="node-list" aria-label="Nodes in ${esc(e.name)}">${nodeList(e).map((n) => `
        <li><span class="li-ico${n.hot ? ' hot' : ''}">${iconSvg(n.icon, 18)}</span>
          <span class="li-text"><span class="li-name">${esc(n.name)}</span>${n.note ? `<span class="li-note${n.hot ? '' : ' calm-note'}">${esc(n.note)}</span>` : ''}${(n.checks ?? []).map((c) => `<span class="li-check" data-testid="scan-check"><span class="ck-k">Check:</span> ${esc(c)}</span>`).join('')}</span></li>`).join('')}
      </ul>`;
}

/** One article per hotspot. */
export function hotspotCardsMarkup(e: Entry): string {
  return hotspotCards(e).map((c) => `
      <article class="hcard" data-testid="hotspot-card">
        <span class="h-ico">${iconSvg(c.icon, 20)}</span>
        <div class="h-main">
          <div class="h-top"><h4 class="h-title">${esc(c.title)}</h4><span class="h-eff"><span class="dot"></span>${esc(c.effect)}</span></div>
          <p class="mono h-found">${esc(c.found)}</p>
          <div class="h-cols">
            <div><p class="h-k">Why it adds to your bill</p><p class="h-why">${esc(c.why)}</p></div>
            <div><p class="h-k">What to change</p><p class="h-fix">${esc(c.fix)}</p></div>
          </div>
        </div>
      </article>`).join('');
}
