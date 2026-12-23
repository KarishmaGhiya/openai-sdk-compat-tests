import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import { root } from '../lib/io.mjs';
import { uncheckedFoundryModels } from '../lib/foundry-models.mjs';

// Prints the FOUNDRY_SKIP_MODELS list for the checkboxes left unticked in the Foundry models parity workflow.
try {
  const workflow = YAML.parse(await readFile(join(root, '.github', 'workflows', 'foundry-models-parity.yml'), 'utf8'));
  console.log(uncheckedFoundryModels(workflow.on.workflow_dispatch.inputs, JSON.parse(process.env.WORKFLOW_INPUTS || '{}')));
} catch (error) {
  console.error(`::error::${error.message}`);
  process.exitCode = 1;
}
