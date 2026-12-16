# 程序化道具配方

按参数化建模和分层装配的做法，将部件、材质与变换存入项目配方。使用 Blender 原生网格、曲线、修改器和节点生成可编辑候选，重开后依据实测几何与图像判定技术指标。美术取舍由作者复核。

从[插件入口](../../plugins/stylized-prop/index.mjs)导入以下函数。完整调用见[独立实机测试](../../test/features/stylized-prop/blender-integration.test.mjs)。

1. 用 `validatePropRecipe(raw)` 检查输入。成功返回规范化配方和摘要。局部调整可用 `applyRecipePatch`，修订后重新校验。
2. 用 `resolveBlenderExecutable()` 查找已批准的 Blender，向 `buildAndInspectProp({ recipe, blenderExecutable, outDir })` 传入配方、程序绝对路径和未占用的输出目录。默认生成四个视角和总览图。只处理可信本地输入。
3. 构建与独立回读都成功后，将 `readback` 和已校验的配方交给 `evaluatePropQuality`。核对部件、尺度、材质、UV、悬空情况与视图证据。技术检查不能替代美术验收。

配方决定造型与参数。设备、原生版本、渲染耗时与文件元数据可能影响输出字节。项目负责保存配方、执行环境、原生工程和复核结果。
