import { createRequire } from 'node:module';

type QrCode = { addData(text: string): void; make(): void; getModuleCount(): number; isDark(row: number, col: number): boolean };

// The encoder inside qrcode-terminal, which itself only prints to a terminal.
const require = createRequire(import.meta.url);
const QRCode = require('qrcode-terminal/vendor/QRCode') as new (version: number, errorLevel: number) => QrCode;
const LEVEL_M = 0;

/** A QR code as an SVG image, black on white with the empty border scanners need. */
export function qrSvg(text: string): string {
  const qr = new QRCode(-1, LEVEL_M);
  qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  let path = '';
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (qr.isDark(y, x)) path += `M${x + 4} ${y + 4}h1v1h-1z`;
  const full = size + 8;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges" role="img" aria-label="QR code"><path fill="#fff" d="M0 0h${full}v${full}H0z"/><path d="${path}"/></svg>`;
}
