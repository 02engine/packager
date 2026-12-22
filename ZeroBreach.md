# ZeroBreach 离线发布模式

ZeroBreach 为 SB3 作品提供离线发布保护。它预编译脚本，加密运行数据和内置素材，移除编辑信息，并让角色共享相同的代码和资源。适合的数值表达式会编译为 WebAssembly。

## 使用

打开独立打包器，载入 SB3，在“高级选项”中勾选 **ZeroBreach**，然后预览或打包。总开关默认关闭。启用后会接管预编译、混淆、私有 Scratch 上下文及扩展嵌入。取消勾选会恢复原有选项。请保留原始 SB3。

四个附加选项默认勾选，取消任何一项都不会关闭发布包加密。

| 选项 | 实际处理 |
| --- | --- |
| 精简素材和名称 | 标准积木项目从事件入口追踪到被调用的自定义积木。按角色检查造型、声音、监视器、属性和变量作用域。按名称切换的造型可单独保留，按序访问时保持索引。清理 PNG 时间及制作软件标记，保留版权、色彩和像素数据。对相同格式的重复文件先比较摘要再核对字节。 |
| 跨角色复用 | 将编译后的脚本定义放入全局表。运行时按原顺序注册事件和过程，每个线程仍有自己的角色、变量和执行状态。自定义代码和未知扩展会限制复用。 |
| 预计算固定表达式 | 预计算纯算术、比较、逻辑和文本表达式，传播只读私有变量、连续赋值与可内联的过程参数。移除已确定不会执行的分支、零次循环和被覆盖的冗余赋值。随机数、计时器和有副作用的操作保留到运行时。 |
| 合并静态装饰 | 将图层相邻、无事件、无可观测状态的同类装饰角色合成一层，按原图层顺序绘制。支持简单几何 SVG 和仅含透明或不透明像素的二倍分辨率 PNG。保留后续角色和事件的对应关系。 |

### 图层顺序与遮挡

打包器依据 `layerOrder` 从后往前绘制，只合并层号连续的装饰角色。角色面板顺序用于绑定事件与脚本。舞台单独保留，遇到活动角色、隐藏角色、被其他脚本引用的角色或不连续的层号时结束当前分组。比如第 3 层有活动角色，第 1、2 层和第 4、5 层可各自合成一层，第 3 层仍夹在两者中间。

涉及前移或后移指定层数、置顶或置底、克隆、拖动、点击、碰撞、扩展，或无法确认层序的作品会跳过合并。重叠的 SVG 分开绘制。只有能确定图形四周留有透明边距的 SVG 才参与合成，避免非整数倍缩放时改变边缘采样。符合条件的 PNG 按原遮挡顺序逐像素合成，透明像素会保留下方颜色。

合并前还会检查位置、尺寸、朝向、旋转中心和纹理大小。复杂 SVG、带色彩配置的 PNG、半透明 PNG 和超出舞台范围的装饰保留原样。合并可减少角色数量，封装体积有时会略增。若作品对缩放时的像素采样特别敏感，可单独关闭这项优化进行对照。

## 查看发布报告

下载区显示编译、共享、预计算、图层合成、素材精简和发布体积统计。Node API 的 `packager.releaseReport` 还提供以下字段。

| 字段 | 含义 |
| --- | --- |
| `disconnectedBlocks`、`removedBranches`、`eliminatedStores` | 跳过的不可达积木、移除的分支或循环、消除的冗余赋值。 |
| `metadataOnly` | 编译 VM 是否只读取造型和声音名称。打包器仍会读取实际发布和合成所需的素材。 |
| `bakedLayers`、`mergedSprites`、`dynamicAssets` | 合成图层数、因合并减少的角色数、需完整保留某类素材顺序的对象数。 |
| `bakeSkippedReason`、`svgSeparations` | 整体跳过合并的原因可能是动态调层（`dynamicLayers`）、层序不确定（`invalidOrder`）、交互（`interaction`）或扩展等外部依赖（`external`）。后者记录因 SVG 重叠而拆分合成组的次数。 |
| `assetReferences`、`assets`、`sharedReferenceBytes` | 合并、裁剪后的引用数、写入的独立文件数、同一源文件被额外引用的逻辑字节数。 |
| `assetInputBytes`、`assetOutputBytes` | 裁剪和合成之后，去重与元数据清理前后的未压缩文件字节数。两者之差等于 `deduplicatedBytes + metadataBytes`。重复引用同一文件不会增加这项节省量。 |
| `payloadBytes`、`releaseBytes`、`directoryBytes`、`compressedPages` | 压缩前的全部发布数据大小、最终发布载荷大小、其中的目录大小和使用压缩的页数。大小单位为字节，均不包括播放器外壳。 |

## 发布格式与兼容性

- Packager v4.0.0 采用 ZeroBreach 发布格式 v3。HTML 内嵌作品数据，多文件包使用 `release.o2`。多文件发布时请一起分发同一次构建生成的播放器和载荷。共用加载器兼容早期和正式的 v2 格式。
- v3 将编译程序、可选 Wasm 模块、运行状态和资源写入 256 KiB 的数据页。需要压缩的页面仅在压缩后更小时使用压缩结果。目录和页面通过 AES-GCM 认证加密。内容损坏或不匹配时停止加载，不回退到分发源工程。
- 本版支持最大 1 GiB 的未压缩载荷及 16 MiB 的加密目录。浏览器可用内存可能进一步限制作品大小。大文件建议优先测试多文件版。
- 播放器需要 Web Crypto，含数学模块的作品还需要 WebAssembly。单文件 HTML 可在支持这些接口的本地浏览器中打开，网页建议使用 HTTPS 或 localhost。网络扩展和云变量仍取决于网络环境。
- 沿用 VM 的素材请求并发、广播、克隆和线程调度。页面解密发生在加载阶段，相同页面的同时读取会合并，不在帧循环增加解密或解释分派。
- 单文件 HTML 以 64 KiB 为单位直接编码到最终输出缓冲区。标准积木工程在编译时跳过整批媒体解码。含扩展或自定义代码的工程保留完整编译加载流程。
- 外壳图标、加载图、光标、自定义 JS 和 CSS、外部扩展等可能出现在作品载荷之外。动态广播、名称查询、监视器、云变量和部分扩展需要保留名称。私有上下文可能影响依赖全局 VM 的自定义代码。请仅使用可信扩展。
- 离线作品仍可被分析。发布包省略原始积木图和编辑信息，运行逻辑和实际显示、播放的内容仍可能被研究或记录。不会将 SVG 栅格化、转码音频或预先运行任意作者脚本。

## 集成与依赖

Packager 在 `package.json` 和 `bun.lock` 中固定了支持 `window.tempExt` 的 02Engine VM 和支持 Spine 皮肤的渲染器。导出的 Node CLI 使用同一版 VM。Node.js 打包接口可从内嵌脚本的静态 `getInfo()` 声明读取积木类型，实际扩展在浏览器播放器中加载。依赖 WebGL 的作品仍需在图形环境中运行。

打包器直接依赖 `pako 1.0.11` 和 `pngjs 6.0.0`。PNG 合成仅用于打包阶段，导出的 Node CLI 无需增加 PNG 依赖。无需手动修改 `node_modules`。生产构建继续串行处理打包器与播放器目标。

关键文件包括 [编译与链接](src/packager/zero/compiler.js)、[表达式预计算](src/packager/zero/fold.js)、[引用分析](src/packager/zero/references.js)、[运行状态](src/packager/zero/state.js)、[图层合成](src/packager/zero/scene.js)、[素材](src/packager/zero/assets.js)、[HTML 分块写入](src/packager/zero/inline.js)、[页面写入](src/packager/zero/container.js)、[页面读取](src/common/zero-container.js) 和 [共享加载器](src/common/zero-runtime.js)。

## 构建与复测

在仓库根目录使用 Node.js 22 或更新版本以及 Bun。生产构建脚本会清理 `dist`，生成多个版本时先将需要保留的独立文件另存。

```sh
bun install --frozen-lockfile
npm test -- --runInBand
bun test --max-concurrency 1
npm run build-node-prod
node test/packager/benchmark-release.cjs
npm run build-standalone-prod
```

性能脚本比较普通 v1 预编译和 v3 发布模式，包含 10 次预热和 31 次测量，每次运行一万次循环、数值计算及一次广播等待，并检查结果。测量不含网页渲染、构建和文件读取，不能直接推算任意作品帧率。
