// Regenerates src/features/sync/pull/rithmic/proto.json from the R|Protocol kit's proto files (licensed, kept outside the repo).
// Usage: node scripts/rithmic-proto.mjs <kit proto dir>
// Only the messages the Rithmic pull uses are loaded; the kit itself is never copied.
import protobuf from 'protobufjs';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = process.argv[2];
if (!dir) throw new Error('Usage: node scripts/rithmic-proto.mjs <kit proto dir>');

const FILES = [
  'base', 'forced_logout', 'exchange_order_notification',
  'request_login', 'response_login', 'request_logout', 'response_logout', 'request_reference_data', 'response_reference_data', 'request_heartbeat', 'response_heartbeat',
  'request_rithmic_system_info', 'response_rithmic_system_info', 'request_account_list', 'response_account_list',
  'request_product_rms_info', 'response_product_rms_info', 'request_show_fill_history', 'response_show_fill_history',
  'request_show_order_history_dates', 'response_show_order_history_dates', 'request_show_order_history_summary', 'response_show_order_history_summary',
];

const root = new protobuf.Root();
for (const f of FILES) root.loadSync(join(resolve(dir), `${f}.proto`), { keepCase: true });
const out = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src/features/sync/pull/rithmic/proto.json');
writeFileSync(out, `${JSON.stringify(root.toJSON(), null, 1)}\n`);
console.log(`wrote ${out}`);
