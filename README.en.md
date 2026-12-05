# DSH-Modeler

[简体中文](README.md)

DSH-Modeler is an AI-first, local tool for turning custom panel furniture designs into **panel cut lists and quick estimates**. It is designed around the workflows of cabinet shops and production detailing teams in China. Give an AI agent a SketchUp model (SKP), a CAD drawing (DXF), or cabinet dimensions. The agent can use this Markdown guide to review the input, build a cabinet through DSH's API, JSON commands, or CLI, and export a cut list. Use the 3D workbench to verify the assembly, resolve open questions, and adjust individual panels.

Configure panel thickness, back panel construction, edge banding, stock sheet sizes, and grain direction for your shop. Cam-lock connector settings can include hole diameter, depth, spacing, and drilling direction. Other hardware can use its own rules and dimensions. Combine the cut list, nesting results, and confirmed hardware quantities with your own prices to estimate an order.

![A synthetic five-panel cabinet rotating in DSH's 3D workbench](assets/demo-model.gif)

> This source release includes the local web workbench, cabinet modeling through the API and CLI, cut lists, and assembly review. Nesting requires an external solver. This snapshot omits the factory NC postprocessor. The NC and hardware-list images illustrate outputs from the wider workflow. Desktop packaging remains in development.

## Start with the demo cabinet

The [demo directory](examples/public-demo/) contains a five-panel cabinet measuring **480 mm wide × 600 mm high × 320 mm deep**. It includes a [project file](examples/public-demo/project_拆单.json), a [cabinet module](examples/public-demo/modules/public_demo_box.json), and empty hardware and rules directories. Joinery is intentionally left unconfigured so you can focus on modeling, cut list export, and reviewing checks.

### Open the workbench in a browser

Run these commands from the repository root in a POSIX shell. The demo was verified with Node.js 22 and pnpm 12.

```bash
pnpm install --frozen-lockfile
pnpm -C ui build
```

Dependency installation requires access to your configured package registry. Once built, the workbench runs on the local loopback interface. The demo stores workspace and project data under `out/`.

```bash
DSH_MODELER_APP_DATA="$PWD/out/public-demo-appdata" \
  node --import tsx server/serve.ts \
  --modules examples/public-demo/modules \
  --hardware examples/public-demo/hardware \
  --rules examples/public-demo/rules \
  --projects out/public-demo-projects \
  --host 127.0.0.1 --port 7391
```

Open the URL printed in the terminal. The example uses [http://127.0.0.1:7391/](http://127.0.0.1:7391/). When you finish, save the project and press `Ctrl+C` in the terminal to stop the server.

1. In **建模拆单** (Modeling and Detailing), open **项目 → 导入项目 JSON** (Project → Import Project JSON) and select `project_拆单.json`. To start from an empty workspace, select **Five-panel demo box** in the left sidebar and click **加入项目** (Add to Project).
2. Select the cabinet to inspect its 3D model and panel list. Change Width, Height, or Depth and check how the affected panel dimensions change.
3. In **当前板件设置** (Selected Panel Settings), review the effective edge banding. Thickness is entered in millimeters and affects cut dimensions. This panel also contains the label note and the non-rectangular part marker.
4. Choose **生产输出 → 导出料单 CSV** (Production Output → Export Cut List CSV) to export the finished panel dimensions. Go to **检查与输出** (Checks and Output) to review checks for the output you need. Save the project so you can reopen or reimport it later.

![Selecting the bottom panel highlights it in both the 3D model and the panel list](assets/demo-workbench.png)

### Export a cut list from the CLI

Run this command directly from the repository root.

```bash
node --import tsx cli.ts build examples/public-demo/project_拆单.json \
  --modules examples/public-demo/modules \
  --hardware examples/public-demo/hardware \
  --rules examples/public-demo/rules \
  --out out/public-demo
```

Open `out/public-demo/cutlist.csv`. The original demo produces five panel rows.

| Panels | Finished dimensions (mm) | Quantity |
| --- | --- | ---: |
| Left and right side panels | 600 × 320 × 16 | 2 |
| Top and bottom panels | 448 × 320 × 16 | 2 |
| Back panel | 568 × 448 × 16 | 1 |

Running the `holes` command on this example is expected to report `HOLE_NOT_CONFIGURED`. To generate holes for your own project, define its connections and configure the matching joinery rules.

## Create a cabinet module for your shop

Copy the demo module into your own module directory and assign it a unique `id` and `version`. Define dimension ranges in `params`. In `panels`, give each board a stable ID, thickness, dimension formulas, material, grain direction, edge banding, and assembly position and orientation. Formulas reference parameters as `[name]`. For example, `[W]-2*[T]` gives the bottom panel dimension along the cabinet width after allowing for both sides. Panel length and width use the panel's local axes.

Restart with `--modules` pointing to your module directory and create a cabinet from the new module. Check the cut list and assembly at the default, minimum, and maximum sizes. Projects are bound to the module version and content fingerprint used to create them. Increment the module version when changing its structure and verify any existing projects you migrate.

## Panel dimensions, nesting, and labels

- **Finished dimensions** describe the assembled panel. **Cut dimensions** account for the effective edge banding on each edge. Sheet nesting uses cut dimensions. For machine output, also verify tooling and stock margins.
- Nesting requires a working Python environment and a compatible `nest_sheets.py`. Start the server with `--python` pointing to the interpreter and `--nest-tools` pointing to the script's directory. Check sheet size, part spacing, cutter diameter, sheet margins, and grain direction. The demo cut list can run without external nesting tools.
- Print labels from the current nesting result. The default paper size is 80 × 50 mm, and 60 × 40 mm is available in label settings. The 80 × 50 mm format shows the entire stock sheet on the right, with the current part filled in black. Labels print the panel note with a ★ and mark non-rectangular parts with a ●. The four edge-banding flags follow the order ↓ ↑ ← →.
- Re-run nesting after changing dimensions, edge banding, or other settings that affect the layout. Production labels use a verified panel identity map. Labels without a mapping are marked for internal review.

### Nesting demo

Open **排样** (Nesting) with the same demo cabinet. Set the sheet to **1220 × 1000 mm**, the part spacing to **7 mm**, the cutter diameter to **6 mm**, the sheet margin to **3 mm**, and the seed to **42**. Click **重新排样** (Recalculate Nesting). All five parts fit on one 16 mm sheet, and the workbench displays **76% utilization**. Click **导出 PNG** (Export PNG) to save the sheet layout.

![Five cabinet panels nested on a single 1220 × 1000 mm sheet](assets/demo-nesting.png)

These settings are for the demo. Reproducing it from source requires a configured Python 3.12 environment and a compatible nesting script. If the source tree has no `adapter/python_bootstrap.py`, copy `tools/cad_import/python_bootstrap.py` to that location before starting the server with the `--python` and `--nest-tools` flags above.

## Build a cabinet through the API

Start the server with the browser command above and use an **empty demo workspace**. If you already imported the example, save it and run this in a separate empty workspace. The script checks that the workspace is empty, creates a cabinet, changes its width, exports the cut list, and runs cut list preflight. If the server reports a different port, update the base URL.

```bash
node --input-type=module - <<'JS'
const base = 'http://127.0.0.1:7391';

async function call(path, body, context) {
  const response = await fetch(base + path, body === undefined ? {} : {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-DSH-Workspace': JSON.stringify(context),
    },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok || result.ok === false) {
    throw new Error(result.error?.message ?? `HTTP ${response.status}`);
  }
  return result;
}

const state = await call('/api/state');
const meta = await call('/api/workspace');
if (state.cabinets.length || meta.dirty || meta.projectId) {
  throw new Error('Run this in an empty demo workspace');
}
await call('/api/command', {
  action: 'create_cabinet', id: 'API-DEMO', module: 'public_demo_box',
}, meta.context);
const current = async () => (await call('/api/workspace')).context;
await call('/api/command', {
  action: 'set_param', id: 'API-DEMO', key: 'W', value: 500,
}, await current());
const result = await call('/api/command', { action: 'export_cutlist' }, await current());
const check = await call('/api/workspace/preflight', { target: 'cutlist' }, await current());
if (!check.report.ok) throw new Error(JSON.stringify(check.report.errors));
process.stdout.write(result.payload.csv);
JS
```

After the cabinet width changes to 500 mm, the top, bottom, and back panels should span 468 mm between the sides. If another client changes the project while the script is running, the service rejects requests that use stale workspace context. Read the current state and verify the target before retrying. Use `GET /api/modules` to discover available modules and parameters. Use panel IDs returned by DSH when targeting panels in scripts.

### Give this guide to an AI agent

Provide the source drawing or model, confirmed cabinet construction, and the shop's material, dimension, grain, and edge-banding requirements. Ask the agent to identify what is confirmed and record items that still need a decision. Have it use the API, JSON commands, or CLI to create and save a project JSON, then export and verify a fresh cut list. Open the workbench when a drawing or assembly needs visual review.

## CAD, SketchUp, and machine exports

Install the optional Python packages listed in `tools/cad_import/requirements.txt` to read DXF and SKP files. The repository includes three generated geometry samples. Extraction coverage depends on the contents of each file. After import, verify units, components, panel dimensions, and orientation before building the editable project. Review hardware, edge banding, machining faces, and joinery rules separately.

BAN, NC, and label drafts depend on the current project, its nesting result where required, and the applicable machine and machining configuration. Before releasing a job to the shop floor, validate file recognition, measurements, barcode scanning, and trial assembly for the actual equipment and operation. The synthetic demo ships with empty drilling rules.

## Sample exports

The five-panel demo exports one rectangular cutting program and a block-to-panel identity file. The screenshot shows an excerpt from the generated NC program and uses synthetic panel IDs.

![NC program and the five cutting blocks matched to their source panels](assets/demo-nc.png)

The hardware list uses a separate synthetic cabinet with a swing door and an adjustable shelf. The companion quoting tool estimates the quantities. Check the confirmed joinery, hardware models, and configuration before purchasing.

![Hardware estimate generated by the companion quoting tool](assets/demo-hardware.png)

## Code and contributions

| Path | Purpose |
| --- | --- |
| `core/` | Cabinet modules, formulas, panels, assembly coordinates, and project commands |
| `adapter/` | Cut lists, preflight, nesting, machine exports, and labels |
| `server/`, `cli.ts` | Local service and command-line entry points |
| `ui/` | Modeling, assembly review, and export controls |

For bug reports and contributions, reproduce the issue with a minimal synthetic project. Include the expected and actual results, the OS and application version, and the configuration and steps needed to reproduce it. Use authorized channels for real customer drawings, machine files, and shop data.

## License

The project source is released under the [MIT License](LICENSE). Copyright © 2026 福建炒饭同乡会. Dependencies are provided under their respective upstream licenses. See [Third-party dependencies](THIRD_PARTY.md).
