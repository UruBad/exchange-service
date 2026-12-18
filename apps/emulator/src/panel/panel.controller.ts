import { fileURLToPath } from 'node:url';
import { Controller, Get, Res, UseGuards } from '@nestjs/common';
import { LocalHost } from '../local-host.js';

type Response = {
  setHeader(name: string, value: string): void;
  sendFile(name: string, options: { root: string }): void;
};

const root = fileURLToPath(new URL('./public', import.meta.url));
const CSP = [
  "default-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function send(res: Response, name: string) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-cache'); // a rebuilt image must not meet an old script
  res.sendFile(name, { root });
}

/** The demonstration page: plain files, no build step. */
@UseGuards(LocalHost)
@Controller()
export class PanelController {
  @Get()
  page(@Res() res: Response) {
    send(res, 'index.html');
  }

  @Get('panel.js')
  script(@Res() res: Response) {
    send(res, 'panel.js');
  }

  @Get('panel.css')
  style(@Res() res: Response) {
    send(res, 'panel.css');
  }

  @Get('panel.svg')
  icon(@Res() res: Response) {
    send(res, 'panel.svg');
  }
}
