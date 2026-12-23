import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import { root } from '../lib/io.mjs';
import { checkedFoundryModels } from '../lib/foundry-models.mjs';

// Prints the FOUNDRY_MODELS allow list for the ticked checkboxes (empty when every box is ticked: run all deployed models).
try {
  const workflow = YAML.parse(await readFile(join(root, '.github', 'workflows', 'foundry-models-parity.yml'), 'utf8'));
  console.log(checkedFoundryModels(workflow.on.workflow_dispatch.inputs, JSON.parse(process.env.WORKFLOW_INPUTS || '{}')));
} catch (error) {
  console.error(`::error::${error.message}`);
  process.exitCode = 1;
}
