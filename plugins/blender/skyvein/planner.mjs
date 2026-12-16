// A4 family design coordinates. Millimetres and linear RGB on the A4 blade chart.
// Shape rails are registered to the 22 structural stations of the approved blade.
// The prior upright, narrow, cordate and deeply lobed specimens bound the family.
import { canonicalDigest, isValidDigest } from '../../../sdk/index.mjs';
import { strata } from '../botany/sample.mjs';

const operatorId = 'skyvein.family.v1';
const shoulders = [
  [1.5, 8, 18, 26, 32, 41, 32, 29],
  [1.5, 12, 29, 39, 49, 63, 45, 37],
  [1.5, 16, 39, 55, 64, 69, 68, 67],
];
const wings = [
  [37, 46, 55, 34, 22, 19],
  [46, 62, 79, 50, 24, 19],
  [54, 64, 73, 55, 37, 33],
  [66, 64, 61, 58, 55, 52],
];
const tips = [
  [20, 21, 18, 14, 9, 4, 1.7, 0],
  [24, 30, 25, 17, 11, 5, 1.8, 0],
  [35, 36, 29, 22, 14, 6, 2, 0],
  [47, 44, 35, 26, 18, 8, 3, 0],
];

// Base, distal pigment, marginal pigment and additional sap highlights.
// The wheel passes from cool shaded tissue to yellow, russet and violet.
const wheel = [
  [[.012,.057,.119], [.025,.262,.228], [.19,.57,.52], [.16,.29,.27]],
  [[.007,.088,.089], [.026,.275,.099], [.39,.64,.266], [.135,.216,.075]],
  [[.028,.12,.044], [.2,.362,.052], [.72,.61,.155], [.215,.193,.028]],
  [[.146,.074,.022], [.52,.25,.049], [.75,.505,.141], [.207,.201,.064]],
  [[.084,.009,.044], [.402,.043,.054], [.721,.225,.136], [.251,.148,.066]],
  [[.042,.016,.096], [.233,.06,.21], [.54,.219,.332], [.268,.165,.21]],
  [[.017,.028,.09], [.062,.152,.27], [.297,.503,.66], [.202,.284,.374]],
];

const fixed = x => Number(x.toFixed(6));
const mix = (a, b, t) => a.map((x, i) => x + (b[i] - x) * t);
function rail(rows, t) {
  const u = t * (rows.length - 1);
  const i = Math.min(rows.length - 2, Math.floor(u));
  return mix(rows[i], rows[i + 1], u - i);
}

function palette(t, margin, marbling) {
  const u = t * wheel.length;
  const i = Math.floor(u);
  const [base, tip, edge, vein] = wheel[i].map((color, j) =>
    mix(color, wheel[(i + 1) % wheel.length][j], u - i).map(fixed));
  return { base, tip, edge, vein, border: fixed(.33 * margin ** 2), marbling: fixed(marbling) };
}

function profile(shoulder, wing, tip) {
  const a = rail(shoulders, shoulder);
  const b = rail(wings, wing);
  const c = rail(tips, tip);
  // Blend at the transition to the central lobe to retain a continuous taper.
  c[0] = .45 * c[0] + .55 * b.at(-1);
  return [...a, ...b, ...c].map(fixed);
}

export function planFamily(input) {
  if (!input || Object.keys(input).sort().join('|') !== 'count|parentDigest|seed') {
    throw new TypeError('Expected exactly seed, count and parentDigest');
  }
  const { seed, count, parentDigest } = input;
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new RangeError('seed must be an unsigned 32-bit integer');
  }
  if (!Number.isSafeInteger(count) || count < 1 || count > 32) throw new RangeError('count must be 1..32');
  if (typeof parentDigest !== 'string' || !isValidDigest(parentDigest)) throw new TypeError('Invalid parentDigest');
  const axes = ['shoulder', 'wing', 'tip', 'hue', 'margin', 'marbling', 'spread', 'height', 'lean', 'wave', 'slope'];
  const samples = strata({ seed, count, axes, namespace: operatorId });
  const recipes = Array.from({ length: count }, (_, i) => {
    const v = axis => samples[axis][i];
    const widths = profile(v('shoulder'), v('wing'), v('tip'));
    const habit = {
      spread: fixed(.85 + .37 * v('spread')),
      height: fixed(.79 + .21 * v('height')),
      lean: fixed(.56 * (v('lean') - .5)),
      wave: fixed(.24 * (v('wave') - .5)),
      slope: fixed(.44 * (v('slope') - .5)),
      scale: fixed(Math.min(.97, Math.max(.82, .97 - (Math.max(...widths) - 55) * .005))),
    };
    return {
      id: 'Ivy-' + String(i + 1).padStart(2, '0'),
      seed: 1 + Number.parseInt(canonicalDigest([operatorId, seed, 'tissue', i]).slice(-7), 16),
      parentDigest, widths, pigment: palette(v('hue'), v('margin'), v('marbling')), habit,
    };
  });
  const plan = { schemaVersion: 1, operatorId, parentDigest, seed, count, recipes };
  return { ...plan, planDigest: canonicalDigest(plan) };
}
