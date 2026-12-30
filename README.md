# visasm

visasm 用 LLVM 22 BOLT 从 ELF 机器码提取基本块（BB）和控制流图（CFG），通过机器码插桩统计执行次数，生成包含汇编、DWARF 源码映射、源码热点和调用图的交互式 HTML 报告。

| 命令 | 用途 | 额外依赖 |
| --- | --- | --- |
| `visasm serve` | 可交互的 Web 工作区，用于配置并运行 Profile | 见下 |
| `visasm profile` | 用 BOLT 统计执行次数，查看热点 CFG 和调用图 | BOLT |

## 公共环境

Python 3.9+
Profile 功能需要 `llvm-bolt`、保留重定位信息的原始 ELF，以及用于源码映射的 DWARF 调试信息。

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -e .
clang -O2 -fno-jump-tables -g -Wl,-q -o demo tests/fixtures/demo.c
```

默认 Compiler command 包含 `-fno-jump-tables`：Clang 17 生成的跳转表会被 LLVM 17 BOLT识别为 multi-entry CFG，导致用户函数没有 `.fdata` 计数；禁用跳转表后，LLVM 17 BOLT 可以正常恢复源码行热度。

## Web前端

```bash
visasm serve .
```

在浏览器打开终端打印的完整地址。服务器监听 `127.0.0.1`，默认端口为 `8765`。可传入文件浏览器的起始目录，并可从该目录继续访问整个服务器文件系统；使用 `--port 0` 可自动分配端口。

Profile 运行完成后，对应源码标签会按该次 Profile 结果着色；显示的是整个 Profile 中映射到该行的最大基本块执行次数。

## BB 热点分析

```bash
visasm profile ./demo -- 2000
```

打开 `visasm-output/profile/demo/report.html`。**Overview** 展示热点函数和 BB 执行次数，**Call graph** 展示 BOLT 解析的直接调用和尾调用。

函数视图的 **Source** 面板沿用 CFG 的对数热度色阶，为当前函数映射到的源码行着色；同一行映射多个基本块时取最大执行次数。
悬浮源码行可查看执行次数、估算运行时长和占比（按实测运行墙钟时间与动态指令占比估算）。

- `--work-dir DIR` 指定插桩 ELF 和 fdata 的存放目录。默认在 `visasm-output/profile/<binary>/` 下为每次运行创建一个 `run-*` 子目录。
- `--fdata-out FILE` 指定生成的 fdata 路径，默认文件名为 `profile.fdata`。
- `--function FILTER` 通过 BOLT 的 `--print-only` 筛选报告中的函数。
- `--bolt-opt OPT` 追加 BOLT 插桩参数，可重复。以 `-` 开头的值用 `--bolt-opt=OPT` 传入。

profile 功能可以拆分为下述3步，并单独执行：BOLT 插桩、运行和报告生成，或复用已有 fdata。

```bash
visasm instrument ./demo
visasm run visasm-output/profile/demo/demo.inst \
  --expect-fdata visasm-output/profile/demo/profile.fdata -- 2000
visasm report ./demo --fdata visasm-output/profile/demo/profile.fdata
```

`instrument` 支持 `--output`、`--fdata-out` 和 `--bolt-opt`。`report` 省略 `--fdata` 时生成静态 CFG 报告。

如果已有 LLVM 22 构建，可单独构建带插桩运行库的 BOLT。以下示例使用 AArch64。

```bash
cmake -S ~/llvm-project-22.1.8/bolt -B ~/bolt-build -G Ninja \
  -DLLVM_DIR=~/llvm-project-22.1.8/build/lib/cmake/llvm \
  -DCMAKE_BUILD_TYPE=Release \
  -DBOLT_TARGETS_TO_BUILD=AArch64 \
  -DBOLT_ENABLE_RUNTIME=ON
ninja -C ~/bolt-build llvm-bolt
export PATH="$HOME/bolt-build/bin:$PATH"
```

`visasm` 优先使用 `--llvm-bin` 和 `PATH`，同时会从 `LD_LIBRARY_PATH` 中的 `<prefix>/lib` 推导 `<prefix>/bin`；也兼容 `LLVM_BIN`、`LLVM_HOME`、`LLVM_DIR`、`LLVM_CONFIG` 以及 PATH 中的 `llvm-config --bindir`。子进程会保留当前 `LD_LIBRARY_PATH`。

## 函数级精度热点

对源码运行 **Run Profile** 时，VISASM 会在 BOLT Profile 之外调用已有的 Perci-Tuner 脚本做函数级精度预处理：先构建全 `long double` 基线，再逐次只把一个函数内部的浮点变量和数学调用降为 `double`，测量相对误差与 speedup，并额外测量全 `double` 参考值。

预处理沿用 Profile 中选择的编译器前缀、包含目录及常见编译/链接选项（如 `-D`、`-std`、`-l`、`-L`、`-Wl`）；临时 `clang` 转发器只服务于 Perci-Tuner 脚本，所有中间文件都留在任务的独立工作目录中。

与 Perci-Tuner 的约定一致，预处理从目标程序标准输出的最后一行读取数值结果；重复运行必须得到相同结果，否则只跳过函数级精度分析，不影响 BOLT Profile 主流程。

Profile 报告的 **Overview** 使用 **Single function test** 与 **Profiling** 两个页签：前者提供函数级性能/精度敏感性散点、汇总指标和测量表，后者保留 BOLT 函数执行热度排序表。两张函数表共享 Perci-Tuner 选择状态，可在任一页签勾选函数并运行 Perci-Tuner。散点按 BOLT 执行热度着色；源码面板保持只显示原有的 BOLT 行级执行热度。预处理不可用时不会阻断 BOLT Profile 主流程。

也可以单独执行：

```bash
visasm hotspots source.c --compile-flag=-O2 --compile-flag=-lm \
  --run-arg=1000 --output hotspots.json
```

## Perci-Tuner 集成

`visasm serve` 的 Profile 报告 **Overview** 支持勾选多个函数。点击 **Run Perci-Tuner** 会打开独立的 Perci-Tuner 标签页；页面以单选形式提供 `PEDD`、`DD`、`HIDD`、`RDD`、`RDD_fast`，并展开误差阈值、重复次数、超时、计时模式、搜索精度范围及高级开关。误差阈值为必填项，点击 Perci-Tuner 页标题栏右侧的 **Search** 后实时执行；搜索状态和完成时间显示在同一标题栏，日志输出到底部 **Run output**。完成后会自动打开结果标签页，以搜索轨迹、配置代际图、最佳配置和评估明细表呈现过程与结果，并结合源码展示 PEDD 剪枝、RDD 预处理散点图/缓存状态和 HIDD 分区信息。

`RDD` 与 `RDD_fast` 的单元素预处理和 all-double 参考始终基于完整 `PrintConfigPass` 源码配置，不受 Overview 中勾选函数或 `-search-range` 限制，因此其 all-double 误差与 Profile 的全源 all-double 基线一致。勾选函数和搜索精度范围只约束后续 DD 搜索空间，以及从全源预处理顺序中截取哪些元素参与搜索。

默认从 `~/perci-tuner` 查找 Perci-Tuner，也可用 `PERCI_TUNER` 指向已有目录。HIDD 会自动执行 HiFPTuner 预处理；Perci-Tuner 相关后端和页面资源位于 `visasm/perci/`。

## 通用报告选项

`visasm profile` 和 `visasm report` 均支持 `-o/--output FILE` 指定 HTML 路径，`--json FILE` 另存结构化数据，`--title TITLE` 设置标题，`--no-source` 跳过 DWARF 源码映射，`--function FILTER` 筛选函数。目标程序的参数放在 `--` 后面。完整选项见 `visasm profile --help` 和 `visasm report --help`。

## 源码与测试

`visasm/profile/` 放置 BOLT 热点分析命令，`visasm/web/` 放置本地 Web 工作区；二者共用 BOLT CFG 解析和 HTML 报告基础组件。

```bash
python -m pip install pytest
python -m pytest -q
```

端到端测试使用 `clang` 编译示例，可通过 `VISASM_CLANG` 指定编译器。
