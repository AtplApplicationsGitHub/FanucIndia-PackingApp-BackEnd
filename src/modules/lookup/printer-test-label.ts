import { BadGatewayException } from '@nestjs/common';
import { createConnection } from 'node:net';

const PORT = 9100;
const TIMEOUT_MS = 5000;

export function sendPrinterTestLabel(host: string, quantity: number): Promise<void> {
  // 50 × 25 mm at 203 dpi (8 dots/mm). The LAN printers use ZPL.
  const zpl = [
    '^XA',
    '^PW400',
    '^LL200',
    '^LH0,0',
    '^FO20,20^A0N,30,28^FDFANUC TEST LABEL^FS',
    '^FO20,68^A0N,22,20^FD50 x 25 mm^FS',
    '^FO20,104^A0N,20,18^FDNetwork (LAN)^FS',
    '^FO260,61^BQN,2,4^FDLA,FANUC-TEST^FS',
    `^PQ${quantity}`,
    '^XZ',
    '',
  ].join('\r\n');

  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port: PORT });
    let connected = false;
    let settled = false;

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new BadGatewayException(connected
        ? 'Print delivery is uncertain. Check the printer before trying again.'
        : message));
    };

    socket.setTimeout(TIMEOUT_MS);
    socket.once('error', () => fail('Could not reach the network printer.'));
    socket.once('timeout', () => fail('The network printer did not respond in time.'));
    socket.once('close', () => fail('The network printer closed the connection.'));
    socket.once('connect', () => {
      connected = true;
      socket.end(zpl, 'ascii');
    });
    socket.once('finish', () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve();
    });
  });
}
