PH.page('Hub', 'hub.html');

const hubId = () => {
  const c = PH.claims();
  return c && c.role === 'hub' ? c.sub : 'hub-1';
};
const batchId = () => PH.get('ph_batch') || 'batch-1';

PH.heading('Scan batches');

PH.card({
  title: '1. Open a batch',
  note: 'A hub token only works for its own hub id (the subject in the token). An admin token works for any hub.',
  fields: [
    { name: 'hub', label: 'Hub id', value: hubId },
    { name: 'batch', label: 'Batch id', value: batchId },
    { name: 'expected', label: 'How many sheets are in the box', type: 'number', value: '10' },
  ],
  button: 'Open batch',
  run: async (v) => {
    const r = await PH.api('scoring', 'POST', `/hubs/${v.hub}/batches`, { batchId: v.batch, expectedSheets: Number(v.expected) });
    if (r.ok) {
      PH.set('ph_batch', v.batch);
      PH.refresh();
    }
    return r;
  },
});

PH.card({
  title: '2. Batch progress',
  fields: [
    { name: 'hub', label: 'Hub id', value: hubId },
    { name: 'batch', label: 'Batch id', value: batchId },
  ],
  button: 'Show',
  run: (v) => PH.api('scoring', 'GET', `/hubs/${v.hub}/batches/${v.batch}`),
});

PH.heading('Upload sheets');

PH.card({
  title: '3. Make a scanned sheet here and upload it',
  note: 'Type the answers as letters: A B C D, a dash for a blank, a question mark for a smudged mark. Leave the roll number empty to send a sheet whose roll number cannot be read (it goes to review). Tick the box to damage the file, which ends up in quarantine.',
  fields: [
    { name: 'hub', label: 'Hub id', value: hubId },
    { name: 'batch', label: 'Batch id', value: batchId },
    { name: 'sheetNo', label: 'Sheet number in the batch', type: 'number', value: '1' },
    { name: 'roll', label: 'Roll number', placeholder: 'PH26 and 7 digits, from the admit card' },
    { name: 'answers', label: 'Answers', value: 'ABCDABCDAB' },
    { name: 'damage', label: 'Damage the file', type: 'checkbox' },
  ],
  button: 'Upload sheet',
  run: async (v) => {
    const bytes = await PH.sheetBytes(v.roll, PH.parseAnswers(v.answers), v.damage);
    const hash = await PH.sha256hex(bytes);
    const r = await PH.api('scoring', 'PUT', `/hubs/${v.hub}/batches/${v.batch}/sheets/${v.sheetNo}`, bytes, {
      headers: { 'content-type': 'application/octet-stream', 'x-content-sha256': hash },
    });
    return { status: r.status, ok: r.ok, data: typeof r.data === 'object' ? Object.assign({ sentSha256: hash }, r.data) : r.data };
  },
});

PH.card({
  title: '4. Upload a file from disk',
  note: 'Sends the bytes as they are. The same sheet number with the same bytes returns the same sheet.',
  fields: [
    { name: 'hub', label: 'Hub id', value: hubId },
    { name: 'batch', label: 'Batch id', value: batchId },
    { name: 'sheetNo', label: 'Sheet number in the batch', type: 'number', value: '1' },
    { name: 'file', label: 'File', type: 'file' },
  ],
  button: 'Upload file',
  run: async (v) => {
    if (!v.file) throw new Error('choose a file first');
    const bytes = new Uint8Array(await v.file.arrayBuffer());
    const hash = await PH.sha256hex(bytes);
    return PH.api('scoring', 'PUT', `/hubs/${v.hub}/batches/${v.batch}/sheets/${v.sheetNo}`, bytes, {
      headers: { 'content-type': 'application/octet-stream', 'x-content-sha256': hash },
    });
  },
});
