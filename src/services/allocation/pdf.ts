import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

const MARGIN = 28;

export interface CardData {
  rollNo: string;
  fullName: string;
  dateOfBirth: string;
  centreName: string;
  district: string;
  shift: number;
  version: number;
  needsGroundFloor: boolean;
  needsScribe: boolean;
  verifyUrl: string;
}

export function formatRollNo(rollNo: number): string {
  return `PH26${String(rollNo).padStart(7, '0')}`;
}

export async function renderAdmitCard(data: CardData): Promise<Buffer> {
  const qr = QRCode.create(data.verifyUrl, { errorCorrectionLevel: 'M' });
  const doc = new PDFDocument({
    size: 'A5',
    margin: MARGIN,
    info: { Title: `Admit card ${data.rollNo}`, Creator: 'ParikshaHub', CreationDate: new Date(0) },
  });
  const parts: Buffer[] = [];
  doc.on('data', (part: Buffer) => parts.push(part));
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(parts)));
    doc.on('error', reject);
  });

  doc.fontSize(16).text('ParikshaHub Examination 2026', { align: 'center' });
  doc.fontSize(12).text('Admit Card', { align: 'center' });
  doc.moveDown(1);

  const left = MARGIN;
  let y = doc.y;
  const row = (label: string, value: string) => {
    doc.fontSize(9).fillColor('#555555').text(label, left, y, { width: 90 });
    doc.fontSize(11).fillColor('#000000').text(value, left + 95, y - 1, { width: 190 });
    y += 24;
  };
  row('Roll number', data.rollNo);
  row('Name', data.fullName);
  row('Date of birth', data.dateOfBirth);
  row('Centre', data.centreName);
  row('District', data.district);
  row('Shift', String(data.shift));
  const arrangements = [
    data.needsGroundFloor ? 'Ground floor seat' : null,
    data.needsScribe ? 'Scribe' : null,
  ].filter((x): x is string => x !== null);
  if (arrangements.length > 0) {
    row('Arrangements', arrangements.join(', '));
  }
  row('Card version', String(data.version));

  const photoX = doc.page.width - MARGIN - 80;
  doc.rect(photoX, 90, 80, 100).stroke('#999999');
  doc.fontSize(8).fillColor('#999999').text('Photo', photoX, 135, { width: 80, align: 'center' });

  const cell = 3;
  const size = qr.modules.size;
  const qrX = doc.page.width - MARGIN - size * cell;
  const qrY = doc.page.height - MARGIN - size * cell - 20;
  doc.fillColor('#000000');
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (qr.modules.data[r * size + c]) {
        doc.rect(qrX + c * cell, qrY + r * cell, cell, cell).fill();
      }
    }
  }
  doc.fontSize(7).fillColor('#555555').text('Scan to check this card is current', qrX - 40, qrY + size * cell + 4, {
    width: size * cell + 40,
    align: 'right',
  });
  doc.end();
  return finished;
}
