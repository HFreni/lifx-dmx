// DMX channel → canonical HSBK { hue: 0-360, saturation: 0-100, brightness: 0-100, kelvin: 2500-9000 }

function rgbToHsv(r, g, b, maxIn = 255) {
  r /= maxIn; g /= maxIn; b /= maxIn;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : (d / max) * 100;
  const v = max * 100;
  return { h, s, v };
}

const u16 = (hi, lo) => (hi << 8) | lo;

const KELVIN_MIN = 2500;
const KELVIN_MAX = 9000;
const kelvinFrom8 = (b) => KELVIN_MIN + (b / 255) * (KELVIN_MAX - KELVIN_MIN);
const kelvinFrom16 = (b1, b2) => KELVIN_MIN + (((b1 << 8) | b2) / 65535) * (KELVIN_MAX - KELVIN_MIN);

const MODES = {
  rgb: {
    label: 'RGB (3ch: R, G, B)',
    channels: 3,
    convert: ([r, g, b]) => {
      const { h, s, v } = rgbToHsv(r, g, b);
      return { hue: h, saturation: s, brightness: v, kelvin: 3500 };
    },
  },
  rgbd: {
    label: 'RGB + Dimmer (4ch: R, G, B, Dim)',
    channels: 4,
    convert: ([r, g, b, d]) => {
      const { h, s, v } = rgbToHsv(r, g, b);
      return { hue: h, saturation: s, brightness: v * (d / 255), kelvin: 3500 };
    },
  },
  drgb: {
    label: 'Dimmer + RGB (4ch: Dim, R, G, B)',
    channels: 4,
    convert: ([d, r, g, b]) => {
      const { h, s, v } = rgbToHsv(r, g, b);
      return { hue: h, saturation: s, brightness: v * (d / 255), kelvin: 3500 };
    },
  },
  rgbw: {
    label: 'RGBW (4ch: R, G, B, White)',
    channels: 4,
    convert: ([r, g, b, w]) => {
      // Mix: white channel pulls saturation toward 0 and adds brightness floor at warm CT
      const { h, s, v } = rgbToHsv(r, g, b);
      const wn = w / 255;
      const colorBright = v;
      const desat = Math.max(0, s * (1 - wn));
      const bright = Math.max(colorBright, wn * 100);
      return { hue: h, saturation: desat, brightness: bright, kelvin: 3000 };
    },
  },
  drgbw: {
    label: 'Dimmer + RGBW (5ch: Dim, R, G, B, W)',
    channels: 5,
    convert: ([d, r, g, b, w]) => {
      const { h, s, v } = rgbToHsv(r, g, b);
      const wn = w / 255;
      const desat = Math.max(0, s * (1 - wn));
      const bright = Math.max(v, wn * 100) * (d / 255);
      return { hue: h, saturation: desat, brightness: bright, kelvin: 3000 };
    },
  },
  rgbcw: {
    label: 'RGB + CW + WW (5ch: R, G, B, CW, WW)',
    channels: 5,
    convert: ([r, g, b, cw, ww]) => {
      const { h, s, v } = rgbToHsv(r, g, b);
      const cwn = cw / 255;
      const wwn = ww / 255;
      const whiteSum = cwn + wwn;
      let kelvin = 3500;
      if (whiteSum > 0) {
        const mix = cwn / whiteSum; // 0=warm, 1=cool
        kelvin = 2700 + mix * (6500 - 2700);
      }
      const whiteBright = Math.min(1, whiteSum) * 100;
      const desat = whiteSum > 0 ? Math.max(0, s * (1 - Math.min(1, whiteSum))) : s;
      const bright = Math.max(v, whiteBright);
      return { hue: h, saturation: desat, brightness: bright, kelvin };
    },
  },
  hsi: {
    label: 'HSI (3ch: Hue, Sat, Intensity)',
    channels: 3,
    convert: ([h, s, i]) => ({
      hue: (h / 255) * 360,
      saturation: (s / 255) * 100,
      brightness: (i / 255) * 100,
      kelvin: 3500,
    }),
  },
  hsik: {
    label: 'HSIK (4ch: Hue, Sat, Intensity, Kelvin)',
    channels: 4,
    convert: ([h, s, i, k]) => ({
      hue: (h / 255) * 360,
      saturation: (s / 255) * 100,
      brightness: (i / 255) * 100,
      kelvin: kelvinFrom8(k),
    }),
  },
  hsi16: {
    label: 'HSI 16-bit (6ch: H_hi, H_lo, S_hi, S_lo, I_hi, I_lo)',
    channels: 6,
    convert: ([h1, h2, s1, s2, i1, i2]) => ({
      hue: (((h1 << 8) | h2) / 65535) * 360,
      saturation: (((s1 << 8) | s2) / 65535) * 100,
      brightness: (((i1 << 8) | i2) / 65535) * 100,
      kelvin: 3500,
    }),
  },
  hsi16k: {
    label: 'HSIK 16-bit (8ch: H, S, I, K — each 16-bit)',
    channels: 8,
    convert: ([h1, h2, s1, s2, i1, i2, k1, k2]) => ({
      hue: (((h1 << 8) | h2) / 65535) * 360,
      saturation: (((s1 << 8) | s2) / 65535) * 100,
      brightness: (((i1 << 8) | i2) / 65535) * 100,
      kelvin: kelvinFrom16(k1, k2),
    }),
  },
  rgbw16: {
    label: 'RGBW 16-bit (8ch: R, G, B, W — each 16-bit, HI then LO)',
    channels: 8,
    convert: ([r1, r2, g1, g2, b1, b2, w1, w2]) => {
      const { h, s, v } = rgbToHsv(u16(r1, r2), u16(g1, g2), u16(b1, b2), 65535);
      const wn = u16(w1, w2) / 65535;
      const desat = Math.max(0, s * (1 - wn));
      const bright = Math.max(v, wn * 100);
      return { hue: h, saturation: desat, brightness: bright, kelvin: 3000 };
    },
  },
  drgbw16: {
    label: 'Dimmer + RGBW 16-bit (10ch: Dim, R, G, B, W — each 16-bit, HI then LO)',
    channels: 10,
    convert: ([d1, d2, r1, r2, g1, g2, b1, b2, w1, w2]) => {
      const dn = u16(d1, d2) / 65535;
      const { h, s, v } = rgbToHsv(u16(r1, r2), u16(g1, g2), u16(b1, b2), 65535);
      const wn = u16(w1, w2) / 65535;
      const desat = Math.max(0, s * (1 - wn));
      const bright = Math.max(v, wn * 100) * dn;
      return { hue: h, saturation: desat, brightness: bright, kelvin: 3000 };
    },
  },
  ct: {
    label: 'CT (2ch: Kelvin, Intensity)',
    channels: 2,
    convert: ([k, i]) => ({
      hue: 0,
      saturation: 0,
      brightness: (i / 255) * 100,
      kelvin: kelvinFrom8(k),
    }),
  },
  dim: {
    label: 'Dimmer only (1ch)',
    channels: 1,
    convert: ([d]) => ({
      hue: 0,
      saturation: 0,
      brightness: (d / 255) * 100,
      kelvin: 3500,
    }),
  },
};

module.exports = { MODES, rgbToHsv };
