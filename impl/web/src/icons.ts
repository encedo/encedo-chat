/**
 * The UI's icons, one style: SVG in currentColor, a 2 px round stroke - the
 * style of the sign-out, bell, pencil and send icons in index.html.
 *
 * Never a glyph. An emoji is drawn by the platform's colour font, so next to
 * these outlines it showed as a glossy 3D picture (iOS, most of all), and the
 * older plain glyphs shipped as tofu or a green blob (index.html says so at the
 * composer). Content - the reaction set, what people write - keeps its emoji.
 * `test/icons.test.ts` fails on an emoji back in a button, badge or list marker.
 */

const svg = (size: number, body: string): string =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`

const BODY = {
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  laptop: '<rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/>',
  warn: '<path d="M12 3.5 2.5 20h19z"/><path d="M12 10v4.5"/><path d="M12 17.5h.01"/>',
  // A key being agreed: an arc that is not yet closed.
  sync: '<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4v5h-5"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m10.8 12.2 8.7-8.7"/><path d="m16.5 6.5 2.5 2.5"/><path d="m14 9 2 2"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8"/><path d="M18 14.3a6.5 6.5 0 0 1 3.5 5.7"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/>',
  reply: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 6 6v4"/>',
  smile: '<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5a4.5 4.5 0 0 0 7 0"/><path d="M9 9.5h.01"/><path d="M15 9.5h.01"/>',
  down: '<path d="M12 4v15"/><path d="m6 13 6 6 6-6"/>',
  ban: '<circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/>',
  chat: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-4.8A8 8 0 1 1 21 12z"/>',
  // A key kept in hardware (SPEC.md 7.7): the mark of a contact whose key a HEM vouched for.
  shield: '<path d="M12 3l7 3v6c0 4.5-3 7.6-7 9-4-1.4-7-4.5-7-9V6z"/><path d="m9 12 2 2 4-4"/>',
} as const

export type Icon = keyof typeof BODY | 'dot' | 'dot-on'

/** An icon as markup. `dot` / `dot-on` are a CSS circle (`.ico-dot`), not a path. */
export function icon(name: Icon, size = 14): string {
  if (name === 'dot' || name === 'dot-on') return `<span class="ico-dot${name === 'dot-on' ? ' on' : ''}" aria-hidden="true"></span>`
  return svg(size, BODY[name])
}
