# DSH-Modeler

[English](README.en.md)

DSH-Modeler 是面向国内定制板式家具工厂和拆单团队的本地工具，用于 **AI 拆单与快速报价**。把 SKP 模型、CAD 图纸（DXF）或柜体尺寸交给 AI，AI 按这份 Markdown 教程核图，通过 API、JSON 命令或 CLI 调用 DSH 建模和导出料单。拆单员可以用三维工作台复核结构、确认疑点和修改板件。

板厚、背板结构、封边、板幅和纹向，以及三合一的孔径、孔深、站位、朝向和其他五金数据，都可按实际用料与厂规配置。料单、排样和已确认的五金用量可结合本厂单价做报价估算。

![DSH 合成五板柜的三维旋转演示](assets/demo-model.gif)

演示使用下方的合成示例。

> 首版源码包含本地网页工作台、API/CLI 建模、料单与结构核对。排样需外接脚本，机床 NC 后置尚未纳入这份源码。下方 NC 与五金单图片演示完整工作流程中的产物。桌面打包仍在开发中。

## 从合成柜开始

[示例目录](examples/public-demo/)中是一只 **宽 480 × 高 600 × 深 320 mm** 的五板柜，包括[项目文件](examples/public-demo/project_拆单.json)、[柜体模块](examples/public-demo/modules/public_demo_box.json)及空的五金和规则目录。例子的连接需求故意留作待配置，用于学习建模、导料单和检查结果。

### 在浏览器里打开工作台

从源码仓库根目录执行。验证使用 Node.js 22 和 pnpm 12。以下命令以 POSIX shell 为例。

```bash
pnpm install --frozen-lockfile
pnpm -C ui build
```

安装依赖需要访问你配置的包注册表。构建后可用本机回环地址操作。演示项目及工作区数据放在仓库下的 `out/`。

```bash
DSH_MODELER_APP_DATA="$PWD/out/public-demo-appdata" \
  node --import tsx server/serve.ts \
  --modules examples/public-demo/modules \
  --hardware examples/public-demo/hardware \
  --rules examples/public-demo/rules \
  --projects out/public-demo-projects \
  --host 127.0.0.1 --port 7391
```

在浏览器打开终端显示的地址。默认地址为 [http://127.0.0.1:7391/](http://127.0.0.1:7391/)。演示完保存项目，再回到终端按 `Ctrl+C` 停止服务。

1. 在「建模拆单」打开「项目 → 导入项目 JSON」，选择示例的 `project_拆单.json`。也可以在左侧选 **Five-panel demo box**，点击「加入项目」从空工作区建柜。
2. 选中柜体，查看 3D 和板件清单。调整 Width、Height 或 Depth，核对相应板件的尺寸是否随之改变。
3. 在「当前板件设置」查看有效封边。封边以毫米填写，影响开料尺寸。标签备注与异形标记也在这里设置。
4. 用「生产输出 → 导出料单 CSV」得到成品料单。在「检查与输出」根据目标查看检查结果。保存项目，后续可重新导入或打开。

![选中底板后，工作台同时高亮三维板件和板件清单](assets/demo-workbench.png)

### 用 CLI 导出料单

这条命令可单独执行，无需先启动网页：

```bash
node --import tsx cli.ts build examples/public-demo/project_拆单.json \
  --modules examples/public-demo/modules \
  --hardware examples/public-demo/hardware \
  --rules examples/public-demo/rules \
  --out out/public-demo
```

打开 `out/public-demo/cutlist.csv`。原始示例应得到 5 行板件：

| 板件 | 成品尺寸（mm） | 数量 |
| --- | --- | ---: |
| 左右侧板 | 600 × 320 × 16 | 2 |
| 顶板、底板 | 448 × 320 × 16 | 2 |
| 背板 | 568 × 448 × 16 | 1 |

若调用 `holes` 检查这个示例，预期返回 `HOLE_NOT_CONFIGURED`。料单可以核对，做孔需要独立配置连接与规则。

## 新建自己的柜型

从示例模块复制一份到自己的模块目录，给它单独的 `id` 和 `version`。在 `params` 中声明尺寸范围，在 `panels` 中分别给每块板设置稳定的 ID、板厚、长宽公式、材质、纹向、封边和装配位姿。公式用 `[参数名]` 引用参数，例如底板沿柜宽方向的尺寸由 `[W]-2*[T]` 算得。板件的 L/W 按各自的板件轴定义，保持一致。

重启时把 `--modules` 指向自己的模块目录，在工作台新建该模块的柜体。先核对小尺寸、大尺寸及默认尺寸的料单和装配。旧项目绑定它创建时的模块版本和内容指纹，更新结构时给新模块递增版本，并为已有项目单独做迁移核对。

## 尺寸、排样和标签

- **成品尺寸**描述装配后的板件。**开料尺寸**按有效封边逐边扣减。大板排样消费开料尺寸。机床加工还需要另外核对实际刀具和留边。
- 启用排样需要可用的 Python 与兼容的 `nest_sheets.py`。服务启动时用 `--python` 指定解释器，用 `--nest-tools` 指向脚本所在目录。提前核对板幅、件间距、刀径、留边及纹向。这个五板示例的料单流程无需外部排样工具。
- 按当前排样打印标签。80×50 mm 是默认纸型，标签设置中也可选 60×40 mm。80×50 标签右侧有整张大板的定位图，黑色代表本件。有备注显示 ★ 并打印正文，异形件显示 ●。封边四位按 ↓ ↑ ← → 表示是否封边。
- 更改尺寸、封边或其他影响排样的参数后，重新排样再出标签或加工文件。生产标签使用已核实的板号身份映射。无映射的标签会标「内部核对」。

### 排样演示

用同一只合成五板柜，在「排样」页输入示例板幅 **1220 × 1000 mm**，件间距 **7 mm**、刀径 **6 mm**、板边留空 **3 mm**，种子 **42**，点击「重新排样」。五块板都排到同一张 16 mm 示例板上，界面显示 **利用率 76%**。点击「导出 PNG」可带出板面图。

![DSH 排样演示，五块板排在一张 1220 × 1000 mm 大板上](assets/demo-nesting.png)

这些参数只用于展示。源码模式复现需要已配置的 Python 3.12 环境和兼容的排样脚本。若源码目录没有 `adapter/python_bootstrap.py`，先将 `tools/cad_import/python_bootstrap.py` 复制到该位置，再按上面的 `--python` 和 `--nest-tools` 参数启动。

## 用 API 或 AI 建柜

先用上面的浏览器启动命令启动一个**空白演示工作区**。若已导入例子，请先保存，再在另一份空白工作区试跑 API。以下代码会检查工作区是否为空，创建柜体、改宽度、生成料单，并调用预检。若终端显示其他端口，将 URL 改为终端显示的地址。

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
  throw new Error('请在空白演示工作区执行');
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

改宽至 500 mm 后，顶板、底板和背板的柜内宽应为 468 mm。另一个客户端若在请求期间改了项目，服务会拒绝使用过期的工作区上下文。读取新状态、核对目标后再次发命令。用 `GET /api/modules` 查看当前可用模块和参数。脚本应使用返回的板件身份判断目标，避免用板件名字猜编号。

让 AI 拆单时，先提供材料、尺寸、纹向、封边和已确认的结构，缺项保留待确认。让它保存项目 JSON，用 DSH 重新导料单和检查，再核对输出。需要看装配或参考图时再打开工作台。

## CAD、SKP 与加工出口

CAD 和 SKP 的读取需要单独安装 `tools/cad_import/requirements.txt` 中的 Python 依赖。仓库附带三份程序生成的几何样例。能提取哪些板件取决于文件结构。导入后先核对单位、组件、板件尺寸和方向，再形成可编辑项目。解析成功后仍需核对五金、封边、加工面及连接规则。

BAN、NC 与标签的加工草稿需要匹配本次项目、排样及已配置的设备工序。发布到车间前还需针对实际设备验收文件识别、量测、扫码和试装。示例中的孔位配置为空，专用于教程。

## 输出演示

五板柜示例导出一张矩形开料 NC 和一份刀路块身份映射。图中节选真实生成的 NC，板件用合成编号。

![DSH 开料 NC 文件和五个刀路块的板件对照](assets/demo-nc.png)

五金单来自另一只带平开门和活动层板的合成柜。示例用配套报价工具估算数量，实际下单按确认的连接、五金型号和配置复核。

![配套报价工具生成的五金估算单](assets/demo-hardware.png)

## 代码与贡献

| 目录 | 职责 |
| --- | --- |
| `core/` | 柜体模块、参数公式、板件、装配坐标和项目命令 |
| `adapter/` | 料单、预检、排样接口、加工与标签输出 |
| `server/`、`cli.ts` | 本机服务和命令行 |
| `ui/` | 网页建模、结构核对和输出入口 |

提交问题或贡献时，请用最小合成项目重现，说明预期结果、实际结果、系统和软件版本。复现所需的配置与步骤请随示例提供。实际客户图纸、机床程序与工厂资料请在各自的授权范围内交接。

## 许可证

项目源码以 [MIT 许可证](LICENSE) 发布。版权所有 © 2026 福建炒饭同乡会。第三方依赖各自适用其上游许可证，见 [第三方依赖说明](THIRD_PARTY.md)。
