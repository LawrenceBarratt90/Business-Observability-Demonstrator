import fs from 'node:fs';
import path from 'node:path';

export function runtimeStatePath(projectRoot, filename) {
  const directory = process.env.BIZOBS_STATE_DIR
    ? path.resolve(process.env.BIZOBS_STATE_DIR)
    : projectRoot;
  if (process.env.BIZOBS_STATE_DIR) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return path.join(directory, filename);
}