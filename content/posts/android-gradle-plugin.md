---
title: 从 assembleDebug 到 APK：Android Gradle 插件是怎么工作的
dek: 任务图、变体与最终产物
excerpt: CI 上那行「54 actionable tasks」背后，是一条从 Gradle 任务图到 APK 的流水线：变体怎么生成、清单怎么合并、aapt2 和 R8 各管哪一段、出问题时该看哪一层。文中按构建顺序把它们串起来。
date: 2026-11-29
time: 19:36
minutes: 45
tag: Android
hot: true
note: 版本口径为 AGP 9.5.3、Gradle 9.9.3、JDK 17、Build Tools 36.0.0，示例工程在 Windows 11 上实测。
---
![封面：从 assembleDebug 到 APK](/images/android-gradle-plugin/00-cover.webp)

CI 上有一行日志很常见：

```text
BUILD SUCCESSFUL in 51s
54 actionable tasks: 45 executed, 5 from cache, 4 up-to-date
```

这是一个最小的示例工程：单个 Activity，只依赖 `androidx.core`，跑的是 `:app:assemblePaidRelease`。同一台机器上，`assembleFreeDebug` 是 44 个 actionable task，带 `clean` 的一次构建约 12 秒；打开 R8 与资源收缩之后，release 变成 51 秒，APK 从 2,019 KB 掉到 58 KB。

另一行日志也很常见：

```text
Plugin [id: 'com.android.application', version: '9.5.3'] was not found in any of the following sources:
```

这两条日志说的是同一件事的两个方向：一头是 AGP 把多少东西塞进了这 51 秒；另一头是当它找不到自己时，你该去哪里找原因。

这篇文章只用一个最小工程，把 Android Gradle 插件拆开：它在哪里、做了哪些任务、怎么把源码和资源变成 APK、插件可以接在哪些点上、版本与错误该怎么读。文中所有任务名、路径、体积和耗时都来自这次实测；机器不同，绝对值会变，比例和顺序不会。

## 1. 先把它放回 Gradle 里

严格说，AGP 是 Gradle 的一个插件。Gradle 负责构建引擎：解析 `settings.gradle.kts`、评估构建脚本、解析依赖、维护任务图、决定哪些任务可以跳过、把结果写进缓存。AGP 负责 Android 的那部分语义：变体、资源、清单、Dex、打包、签名，以及和 SDK 工具链的对接。官方文档把 AGP 称为 “the official build system for Android applications”，是把这两个东西合起来算的。

把这句话再压一次：AGP 的核心工作，是把 Android 的构建语义翻译成 Gradle 能调度的任务图，并在这张图上提供变体、资源和产物的扩展点。

这个区分不是文字游戏。它直接决定你遇到问题时该看哪一层：

- 依赖冲突、配置缓存、任务没跑、构建扫描，先看 Gradle；
- `namespace` 没写、资源重复、Dex 方法数、签名方案，先看 AGP；
- `aapt2`、`d8`、`r8`、`apksigner` 的具体报错，看 AGP 调用的那个工具。

![插件先是坐标，再是三个相位](/images/android-gradle-plugin/01-phases.webp)

> 图里上半部分是 `plugins { }` 一行最终落到的五个位置；下半部分是 Gradle 的三个相位，以及 AGP 在每个相位里做的事。

### 一行 `plugins { }` 是怎么变成代码的

在模块的 `build.gradle.kts` 里写：

```kotlin
plugins {
    id("com.android.application") version "9.5.3"
}
```

Gradle 并不会去搜一个叫 `com.android.application` 的 jar。它先按 plugin marker 的约定，去仓库里找这个坐标：

```text
com.android.application:com.android.application.gradle.plugin:9.5.3
```

这个 POM 里只有一条有效依赖：

```xml
<dependency>
  <groupId>com.android.tools.build</groupId>
  <artifactId>gradle</artifactId>
  <version>9.5.3</version>
</dependency>
```

也就是说，plugin id 只是入口，真正被下载的是 `com.android.tools.build:gradle`。这个 POM 还解释了 `Plugin ... was not found` 的绝大多数原因：`pluginManagement.repositories` 里没有 `google()`，或者版本号在 Google Maven 上不存在，或者构建处于 `--offline`。错误信息里列的 “following sources” 就是 Gradle 实际查过的仓库，按顺序看一遍，通常比在网上搜报错快。

`settings.gradle.kts` 里对应的一段：

```kotlin
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
    includeBuild("build-logic")
}

dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
    }
}
```

这里有两个 `repositories`，作用不同。`pluginManagement` 管的是“插件从哪里下载”，`dependencyResolutionManagement` 管的是“项目依赖从哪里下载”。AGP 的实现包在 Google Maven，所以 `pluginManagement` 里必须有 `google()`；应用依赖里的 AndroidX 也在 Google Maven，所以下面那个块也要有。只配一个，另一半就会以“找不到”的形式报出来，但报错的位置不一样。

`gradlePluginPortal()` 管的是插件市场的 marker，不是 Google Maven；AGP 的实现包不在 Portal 上。把 `gradlePluginPortal()` 放在第一位不会让 AGP 更快找到，只会让 Gradle 多查一个仓库。

### `gradle` 和 `gradle-api`

AGP 发两个主要 artifact：

- `com.android.tools.build:gradle`：完整实现，包含内部类、任务、编译器和工具集成；
- `com.android.tools.build:gradle-api`：公开 API，包含 `AndroidComponentsExtension`、`Variant`、`SingleArtifact` 和公开 DSL 接口。

写插件时编译期依赖 `gradle-api`，不要依赖 `gradle`。原因很实际：`gradle` 的依赖树大得多，而且内部类会随版本变。官方文档给的建议是，发布给别人的插件用 `compileOnly`，项目内部的 `build-logic` 用 `implementation`：

```kotlin
dependencies {
    // 独立发布的插件：运行时由使用方提供 AGP
    compileOnly("com.android.tools.build:gradle-api:9.5.3")

    // buildSrc / build-logic：构建内运行，需要 AGP 在 classpath 上
    implementation("com.android.tools.build:gradle-api:9.5.3")
}
```

`compileOnly` 还有一个副作用：它不会进测试 classpath。给插件写功能测试时，要再声明一次 `testImplementation`。

`gradle-api` 也不是“小一号的 gradle”。它只包含公开接口，不含实现。编译时你的插件看到的是接口；运行时，主工程里 apply 的 AGP 提供实现。这种“编译期接口、运行期实现”的分离，是插件能跨 AGP 小版本工作的基础。

### 三个相位

Gradle 的一次构建分三个阶段，AGP 在每个阶段做不同的事：

**Initialization。** 读 `settings.gradle.kts`，决定哪些工程参与构建，解析 `pluginManagement` 和 `dependencyResolutionManagement`。`includeBuild("build-logic")` 也是在这里生效：插件工程先被编出来，才能应用到主工程。AGP 的 settings 插件（`com.android.settings`）在这一阶段处理 SDK 路径、版本策略和仓库约束。

**Configuration。** 评估每个工程的构建脚本，创建 DSL 对象，AGP 据此创建变体、注册任务。`android { }` 块里的内容在这一阶段被读成对象；`androidComponents { onVariants { } }` 也是在这一阶段被调用。注意，任务只是被登记，还没有执行。一个常见的误会是“配置阶段会读源码”，不会；它只读构建脚本和 DSL，源码是执行阶段的事。

**Execution。** 只执行被请求的任务及其依赖。任务的 `@TaskAction` 这时才第一次碰文件、调工具。Gradle 会在执行前比较输入输出，决定任务是 `UP-TO-DATE`、`FROM-CACHE` 还是真的跑。

把这三个阶段分开，很多“构建慢”就有了第一层解释：配置阶段每次构建都跑，而且跑在所有任务之前；执行阶段只跑必要的任务。优化前者要靠减少脚本计算、使用 configuration cache；优化后者要靠任务输入输出和 build cache。两件事混在一起谈，通常会把构建脚本改得更复杂。

### AGP 的四个扩展面

从插件的角度看，AGP 提供四层扩展能力，复杂度从低到高：

| 扩展面 | 入口 | 适合做什么 | 稳定性 |
|---|---|---|---|
| DSL | `android { }` | 声明式配置：变体、签名、打包 | 稳定，但会随大版本改默认值 |
| Variant API | `androidComponents { onVariants { } }` | 按变体改属性、挂生成源、接产物 | 7.0 起稳定 |
| Artifacts API | `variant.artifacts` | 读/替换/追加/转换中间产物 | 7.0 起逐步稳定 |
| Instrumentation API | `variant.instrumentation` | 用 ASM 改字节码 | 7.2 起替代 Transform |

越往下，能力越强，和构建性能的耦合也越深。大多数项目只需要前两层；需要写字节码插桩的，才用第四层。

## 2. 一次 `assembleDebug` 展开成什么

在示例工程里执行：

```bash
./gradlew :app:assembleFreeDebug --dry-run
```

`--dry-run` 只算任务图，不执行。输出里一共有 46 个 `:app:` 任务，去掉 `preBuild` 这类锚点，真正有动作的 44 个。下面是从输出里摘的主干，顺序是 Gradle 给的，不是执行顺序：

```text
:app:preBuild
:app:generateFreeDebugBuildConfig
:app:generateFreeDebugResValues
:app:generateFreeDebugVariantStamp
:app:generateFreeDebugResources
:app:packageFreeDebugResources
:app:parseFreeDebugLocalResources
:app:generateFreeDebugRFile
:app:mergeFreeDebugResources
:app:processFreeDebugResources
:app:processFreeDebugMainManifest
:app:stampFreeDebugManifest
:app:processFreeDebugManifestForPackage
:app:compileFreeDebugKotlin
:app:compileFreeDebugJavaWithJavac
:app:dexBuilderFreeDebug
:app:mergeProjectDexFreeDebug
:app:mergeExtDexFreeDebug
:app:mergeLibDexFreeDebug
:app:mergeDexFreeDebug
:app:mergeFreeDebugAssets
:app:compressFreeDebugAssets
:app:packageFreeDebug
:app:assembleFreeDebug
```

`--dry-run` 只回答“会跑哪些任务”，不回答“按什么顺序跑、哪些并行、哪些会被跳过”。它也不执行任务，所以看不到 `FROM-CACHE` 和 `UP-TO-DATE`。把它当成任务图的地图，不要当成构建报告。

![assembleFreeDebug 展开之后](/images/android-gradle-plugin/02-task-graph.webp)

> 五个列分别是生成、合并、编译、Dex、打包。绿色是本项目插件加进去的两个任务；灰色是没有动作的生命周期任务。

### 任务分成五组

把这 46 个任务按职责放一下，会看到很整齐的结构：

| 组 | 代表任务 | 干什么 |
|---|---|---|
| 生成 | `generateFreeDebugBuildConfig`、`generateFreeDebugResValues`、`generateFreeDebugRFile` | 生成 Java 源码或 R 类，供后续编译 |
| 合并与链接 | `mergeFreeDebugResources`、`processFreeDebugResources`、`processFreeDebugMainManifest` | 把多份资源、清单合起来，跑 AAPT2 |
| 编译 | `compileFreeDebugKotlin`、`compileFreeDebugJavaWithJavac` | 把源码编成 class |
| Dex | `dexBuilderFreeDebug`、`merge*DexFreeDebug` | 把 class 转成 dex 并按规则合并 |
| 打包 | `packageFreeDebug`、`assembleFreeDebug` | 打包、签名、产出 APK |

实际的任务比上表多。被省略的还有：

- 资产：`generateFreeDebugAssets`、`mergeFreeDebugAssets`、`compressFreeDebugAssets`；
- native：`mergeFreeDebugJniLibFolders`、`mergeFreeDebugNativeLibs`、`stripFreeDebugDebugSymbols`；
- 检查：`checkFreeDebugAarMetadata`、`checkFreeDebugDuplicateClasses`、`checkFreeDebugClasspath`；
- 签名与元数据：`validateSigningFreeDebug`、`writeFreeDebugAppMetadata`、`writeFreeDebugSigningConfigVersions`；
- 导航与资源索引：`processFreeDebugNavigationResources`、`compileFreeDebugNavigationResources`、`mapFreeDebugSourceSetPaths`。

这些任务在最小工程里大多 `NO-SOURCE` 或 `UP-TO-DATE`，看起来像噪音；但在真实项目里，它们决定了 assets 会不会被压缩、native 库会不会被 strip、重复类会不会在打包前被拦住。

### 生命周期任务与工作任务的差别

`assembleFreeDebug` 本身没有动作，它只是一个生命周期任务，依赖 `packageFreeDebug`。同理，`preBuild` 也没有动作，它的存在是为了给别的任务一个统一的锚点。判断一个任务有没有活干，看它有没有 `@TaskAction`，不要看名字。

生命周期任务的价值在于“稳定的入口”。AGP 每升级一个版本，内部任务名可能变，但 `assembleDebug`、`bundleRelease`、`installDebug` 这些入口基本不变。CI 里应该只依赖这些入口，不要依赖 `packageDebug` 这种中间任务。

### 任务名是可预测的

AGP 的任务名遵循 `前缀 + 变体名 + 后缀` 的规则。示例工程里的变体叫 `freeDebug`，于是：

- `merge` + `FreeDebug` + `Resources` → `mergeFreeDebugResources`
- `compile` + `FreeDebug` + `Kotlin` → `compileFreeDebugKotlin`
- `package` + `FreeDebug` → `packageFreeDebug`

写插件时不要自己拼字符串，用 `variant.computeTaskName("generate", "VariantStamp")`。它会按同样的规则生成名字，变体名大小写、前缀位置都不会错。

这个规则还有一个副作用：任务名会暴露变体信息。看到 `mergePaidReleaseResources`，就知道它属于哪个变体、哪个阶段；排查构建日志时，这比任务类名有用。

### 三种“没跑”

构建日志里经常出现三种状态：

- `UP-TO-DATE`：输入和输出都没变，Gradle 直接跳过；
- `FROM-CACHE`：本机没跑过，但 build cache 里有相同输入的结果，直接取回来；
- `NO-SOURCE`：任务声明了输入目录，但目录里没有匹配的文件，任务不执行。

示例工程的一次 clean build 里，44 个 actionable task 中有 25 个是 `FROM-CACHE`。这就是为什么“全量构建”有时也很快：缓存命中不等于没构建，它只是没重复计算。

Build cache 的键由任务实现和输入决定。Gradle 会把输入路径归一化（`@PathSensitive(PathSensitivity.RELATIVE)`），这样换一个绝对路径、只要相对结构相同，缓存仍然能命中。自定义任务要正确声明输入，原因就在这里：声明错了，缓存要么永远不命中，要么命中错误的结果。

### 任务图是数据流

把任务当成步骤列表，会漏掉最重要的一层：每个任务的输出是下一个任务的输入。`processFreeDebugResources` 产出 `R.jar` 和 `.ap_`；`compileFreeDebugJavaWithJavac` 把 `R.jar` 放进 classpath；`dexBuilderFreeDebug` 读编译出的 class；`packageFreeDebug` 读 dex、`.ap_`、合并后的清单、assets 和 native 库。

Gradle 的任务依赖有两类。一类是显式的 `dependsOn`；另一类是从 `Provider` 推导出来的：任务 B 的输入被设置为任务 A 的输出，Gradle 就自动建立 A → B 的边。AGP 大量使用后者。任务注册代码看起来像“接线”，而不是“写流程”，原因就在这里。

这也解释了为什么“手动删掉 `build/intermediates` 里的某个目录”经常导致奇怪的问题：你删掉的不只是一个文件，而是下游任务的输入。Gradle 会用输入哈希判断任务是否有效，删掉输入只会让它重跑，但如果删的是输出，而任务又被判定为 `UP-TO-DATE`，下游就可能读到不完整的结果。遇到这种情况，`clean` 比手工删目录可靠。

## 3. 变体：Android 构建的核心抽象

很多构建脚本的复杂度，来自一个误解：以为自己在配置 variant。实际上你配置的是 buildType 和 product flavor，variant 是它们乘出来的结果。

示例工程里：

```kotlin
android {
    flavorDimensions += "tier"
    productFlavors {
        create("free") { dimension = "tier" }
        create("paid") {
            dimension = "tier"
            applicationIdSuffix = ".paid"
        }
    }
    buildTypes {
        release { isMinifyEnabled = true }
    }
}
```

两个 flavor、两个 buildType，得到四个变体：

| 变体 | applicationId | 关键差异 |
|---|---|---|
| `freeDebug` | `com.example.app` | debuggable，未压缩 |
| `freeRelease` | `com.example.app` | R8 + 资源收缩 |
| `paidDebug` | `com.example.app.paid` | debuggable，未压缩 |
| `paidRelease` | `com.example.app.paid` | R8 + 资源收缩 |

`applicationIdSuffix = ".paid"` 让 paid 和 free 可以同时装在一台设备上。这是变体最直观的用途：同一份代码，产出多个可并存的安装包。

![变体不是开关，是笛卡尔积](/images/android-gradle-plugin/03-variants.webp)

> 左边是 flavor × buildType 的 2×2；右边是 source set 的叠加顺序；底部是变体名进入 Gradle 配置名之后的样子。

### 变体名的拼接顺序

有多个维度时，变体名按 `flavorDimensions` 的声明顺序拼接，再拼 buildType。例如：

```kotlin
flavorDimensions += listOf("tier", "channel")
productFlavors {
    create("free") { dimension = "tier" }
    create("paid") { dimension = "tier" }
    create("google") { dimension = "channel" }
    create("internal") { dimension = "channel" }
}
```

会得到 `freeGoogleDebug`、`paidInternalRelease` 这样的名字。维度顺序不是装饰：它决定 source set 的优先级，也决定依赖匹配时的默认选择。把 `tier` 放在 `channel` 前面，意味着在匹配依赖时 `tier` 更“重要”；改名或换序会让一批 `src/<variant>/` 目录失效。

### source set 是叠加，不是覆盖

`freeDebug` 的源码来自四个目录：

```text
src/freeDebug/   ← 优先级最高
src/debug/
src/free/
src/main/        ← 优先级最低，所有变体共享
```

同名文件，上层覆盖下层；不同名文件，全部参与构建。资源也是同样的规则，只是资源的合并还多一层 AAPT2 的 overlay 逻辑。清单的优先级顺序与官方文档一致：variant > buildType > flavor（按 `flavorDimensions` 的顺序）> main > 依赖库。

同一个机制也适用于测试：`src/test/` 是单元测试，`src/androidTest/` 是设备测试；加上变体前缀之后，`src/testFreeDebug/`、`src/androidTestPaidRelease/` 会叠加到对应变体上。测试变体本身也是 variant，所以它们的任务名同样带变体前缀，比如 `testFreeDebugUnitTest`、`connectedFreeDebugAndroidTest`。

### 变体感知的依赖

变体名不只出现在任务名里，也出现在 Gradle 的配置名里。示例工程的 release 依赖树可以直接按变体查：

```bash
./gradlew :app:dependencies --configuration paidReleaseRuntimeClasspath
```

输出里能看到 `androidx.core:core:1.13.1` 及其传递依赖，也能看到版本冲突被解析成 `kotlin-stdlib:2.2.10`。这就是变体感知依赖的含义：每个变体有独立的 `compileClasspath` 和 `runtimeClasspath`，本地 library 的变体也会按 flavor 匹配。

匹配规则可以调。library 没有对应 flavor 时，用 `matchingFallbacks` 指定退回顺序：

```kotlin
android {
    productFlavors {
        create("paid") {
            dimension = "tier"
            matchingFallbacks += "free"
        }
    }
}
```

也可以在 app 的 `defaultConfig` 里用 `missingDimensionStrategy`，声明“依赖的 library 没有这个维度时用哪个值”：

```kotlin
android {
    defaultConfig {
        missingDimensionStrategy("tier", "free")
    }
}
```

这两个机制解决的是同一个问题：app 的变体和 library 的变体不一定一一对应，必须有人告诉 AGP 怎么退。

### 变体作用域的值

`BuildConfig` 字段、`resValue`、`manifestPlaceholders`、`signingConfig` 都可以按变体设置。示例工程里，插件给每个变体写了：

```java
public final class BuildConfig {
  public static final boolean DEBUG = Boolean.parseBoolean("true");
  public static final String APPLICATION_ID = "com.example.app";
  public static final String BUILD_TYPE = "debug";
  public static final String FLAVOR = "free";
  public static final int VERSION_CODE = 1;
  public static final String VERSION_NAME = "1.0";
  // written by the Variant API
  public static final String VARIANT_NAME = "freeDebug";
}
```

同一份模板，四个变体会生成四份内容不同的 `BuildConfig.java`。这些值在配置阶段被写进 Variant 对象，在执行阶段由 `generateFreeDebugBuildConfig` 落成文件。

`manifestPlaceholders` 也是同样的机制。它把值注入清单里的 `${placeholder}`，常用于第三方 SDK 的 appKey、推送渠道号。注意字符串要转义，清单里的值不会自动加引号。

### 变体的代价

每多一个 flavor，变体数按 buildType 的数量翻倍；每个变体都会注册一整套任务。示例工程只有四个变体，`assembleFreeDebug` 就排了 46 个任务；如果再加两个维度、三个 flavor，任务数会很快变成几百。CI 上“只跑需要的变体”属于必要的约束，谈不上优化技巧。

AGP 9 里，关闭不需要的变体用 `beforeVariants`：

```kotlin
androidComponents {
    beforeVariants(selector().withBuildType("debug")) { builder ->
        builder.enable = false
    }
}
```

旧的 `variantFilter` 在 AGP 9 已经不可用。`beforeVariants` 比它更早：在变体创建之前就能决定要不要这个变体，从而省掉后面所有任务的注册。

## 4. 六段管线

下面按 `freeDebug` 走一遍。每段给出任务名、工具、产物和常见的失败方式。这些任务名来自 AGP 9.5.3 的实际注册结果，不同小版本可能微调；对不上时，以 `--dry-run` 为准。

![一个 APK 经过的六段管线](/images/android-gradle-plugin/04-pipeline.webp)

> 六段管线与它们的产物、体积、失败方式。数字来自示例工程的 `freeDebug`。

### 4.1 清单：把十几份 AndroidManifest.xml 合成一份

一个 APK 里只能有一份 `AndroidManifest.xml`。构建时参与合并的至少有：

- `src/main/AndroidManifest.xml`；
- 当前 flavor 的清单（`src/free/`）；
- 当前 buildType 的清单（`src/debug/`）；
- 当前变体的清单（`src/freeDebug/`）；
- 每个 AAR 依赖自带的清单。

合并顺序是从低优先级到高优先级：库的清单先并进 main，main 再并进 flavor，依此类推。示例工程的合并结果里，能看到 `androidx.core:core:1.13.1` 贡献的 `appComponentFactory`，以及它传递引入的 `androidx.startup` / `androidx.profileinstaller` 的 provider 和 receiver：

```xml
<application
    android:allowBackup="true"
    android:appComponentFactory="androidx.core.app.CoreComponentFactory"
    android:debuggable="true"
    android:extractNativeLibs="false"
    android:label="AGP Lab"
    android:theme="@android:style/Theme.Material.Light" >
    <provider
        android:name="androidx.startup.InitializationProvider"
        android:authorities="com.example.app.androidx-startup" />
    <receiver
        android:name="androidx.profileinstaller.ProfileInstallReceiver" />
    <meta-data android:name="lab.variant" android:value="freeDebug" />
</application>
```

最后那条 `meta-data` 是本文的插件写进去的，不是库带来的。它证明了 Artifact API 的 transform 确实作用在“合并后的清单”上，而不是原文件。

![清单合并：最后只剩一个 AndroidManifest.xml](/images/android-gradle-plugin/05-manifest.webp)

> 左边是五层清单的优先级；右边是合并结果和 blame 报告。`INJECTED` 表示这一行由 AGP 注入，不在任何源文件里。

AGP 还会往合并结果里注入 `uses-sdk`，把 `package` 对齐到 `namespace`。所以你在源清单里写的 `package` 不再是权威来源；从 AGP 8.0 起，`namespace` 必须写在 `android { }` 里。`uses-sdk` 的 `minSdkVersion` / `targetSdkVersion` 来自 DSL，清单里写同名值会被覆盖。这也是为什么官方建议不要在清单里写 `<uses-sdk>`。

合并冲突时，错误信息会指出是哪个属性、哪两份文件。解决方式写在优先级更高的清单里：

```xml
<application
    android:theme="@style/AppTheme"
    tools:replace="android:theme"
    xmlns:tools="http://schemas.android.com/tools" />
```

`tools:node` 有三个常用值：

- `merge`：默认，逐属性合并；
- `replace`：整条节点替换低优先级的同名节点；
- `remove`：删掉低优先级带来的节点。

`tools:selector` 用来指定只对某个来源生效，参数是库的包名或 `applicationId`。`tools:overrideLibrary` 是另一个常被用到的标记，用于在低版本设备上引入一个 `minSdk` 更高的库；它不会改变运行时的行为，只是让合并器放行。

合并报告在 `build/outputs/logs/manifest-merger-*-report.txt`，示例工程里这份报告 22.4 KB；`build/intermediates/manifest_merge_blame_file/...` 里还有逐行的来源标注。看到一条莫名其妙的 `<uses-permission>`，先去 blame 报告里搜它，通常能直接定位到哪个库加的。

### 4.2 资源：AAPT2 的两趟

资源处理分两趟，这是理解 AGP 资源任务的关键。

**第一趟：compile。** `mergeFreeDebugResources` 把各 source set、各 AAR 的资源合到一起，然后对每个资源文件跑 `aapt2 compile`，产出 `.flat` 文件。示例工程里有 87 个 `.flat`，放在：

```text
build/intermediates/merged_res/freeDebug/mergeFreeDebugResources/
```

`.flat` 是 AAPT2 的中间格式，包含资源名、类型、配置和编译后的值。它的好处是单文件粒度：改一个布局，只重编那一个 `.flat`，不用重编整包资源。AAPT2 的编译命令大致是：

```bash
aapt2 compile -o build/intermediates/merged_res/... \
  --dir src/main/res
```

实际命令由 AGP 拼装，参数更多，包括 `--legacy`、`--no-crunch`、`--pseudo-localize` 等。想看真实命令行，跑 `--info`，在日志里搜 `aapt2`。

**第二趟：link。** `processFreeDebugResources` 把 `.flat`、合并后的清单、`android.jar` 一起交给 `aapt2 link`，产出三样东西：

```text
build/intermediates/linked_resources_binary_format/freeDebug/
    processFreeDebugResources/linked-resources-binary-format-freeDebug.ap_
build/intermediates/compile_and_runtime_r_class_jar/freeDebug/
    processFreeDebugResources/R.jar
build/intermediates/runtime_symbol_list/freeDebug/
    processFreeDebugResources/R.txt
```

`.ap_` 是资源包（`resources.arsc` + 编译后的 `res/`），后面会被 `packageFreeDebug` 塞进 APK；`R.jar` 是运行期 R 类；`R.txt` 是符号表，示例工程里有 210 行。

![资源两趟：先 compile，再 link](/images/android-gradle-plugin/06-aapt2.webp)

> 上半部分是 compile → .flat → link；下半部分是给编译期用的本地 R。两个 R 不是重复劳动，它们服务的阶段不同。

`aapt2 link` 还有一个 `--proto-format` 模式，用于 App Bundle（AAB）。它产出的是 proto 格式的资源，而不是二进制的 `resources.arsc`；Google Play 在分发时再把它转成每个设备需要的二进制格式。AAB 能按 density、ABI、语言拆分，而 APK 不能，原因也在这里。

### 给编译期用的那个 R

`R.java` 的生成有一个鸡生蛋问题：编译 Java/Kotlin 代码时需要 `R`，但 `R` 的完整内容要等所有依赖的资源 link 完才知道。AGP 的解法是分两个 R：

- `generateFreeDebugRFile` 只根据本模块资源生成一个轻量 `R.jar`（示例工程 0.7 KB），让编译先跑起来；
- `processFreeDebugResources` 在链接完成后生成完整的 `R.jar`（18.4 KB），包含依赖资源。

AGP 9 里 app 的 R 字段默认不是 `final`（`android.enableAppCompileTimeRClass`），所以编译器不需要把 R 的值内联进字节码。这带来两个结果：增量编译更快，因为 R 变化不再导致大面积重编；以及 `switch` 语句里不能再用 R 常量，需要改成 `if` 链。

`non-transitive R` 从 AGP 8.0 起默认开启：每个 library 只生成自己的 R，app 引用依赖资源时要用依赖的 R 类（比如 `androidx.core.R`）。R 类变小了，增量编译也更快；代价是迁移时一批 `R.string.xxx` 会报错，需要补 import。

资源还有一个容易忽略的来源：`resValues`。示例工程的插件写了：

```kotlin
variant.resValues.put(
    variant.makeResValueKey("string", "variant_name"),
    ResValue(variant.name)
)
```

生成的文件在：

```text
build/intermediates/packaged_res/freeDebug/packageFreeDebugResources/values/values.xml
```

内容只有一行：

```xml
<string name="variant_name" translatable="false">freeDebug</string>
```

注意，AGP 9.0 把 `resValues` 的默认值改成了关闭。示例工程第一次构建时因为没开 `buildFeatures.resValues`，`R.string.variant_name` 直接编译失败。这类“默认值变了”的坑，比语法错误更难查，因为代码本身没错，错的是构建配置。

资源还可以按语言、密度裁剪。`androidResources.localeFilters` 只保留指定语言的资源（`resConfigs` 的替代）；`androidResources.noCompress` 指定不压缩的文件后缀。前者能显著减小 APK，后者决定这些文件在 zip 里是否被再压一遍，常用于已经压缩过的文件（比如 `.zip`、`.mp3`）。

### 4.3 代码：javac、kotlinc，以及它们看到的 classpath

示例工程同时有 Java 和 Kotlin 源码，但没有 apply `org.jetbrains.kotlin.android`。Kotlin 由 AGP 9 的内置 Kotlin 支持编译：

```text
:app:compileFreeDebugKotlin
:app:compileFreeDebugJavaWithJavac
```

Kotlin 的输出在：

```text
build/intermediates/built_in_kotlinc/freeDebug/compileFreeDebugKotlin/classes/
```

里面能看到 `Greeting.class` 和 `META-INF/app.kotlin_module`。Java 的输出在：

```text
build/intermediates/javac/freeDebug/compileFreeDebugJavaWithJavac/classes/
```

两个任务共享同一条 classpath：R.jar、依赖 AAR 里的 `classes.jar`、注解处理器、以及 `android.jar`。顺序上，Kotlin 先编译，Java 后编译，因为 Java 代码可能引用 Kotlin 类；Kotlin 代码也可能引用 Java 类，这时 Kotlin 编译器会读 Java 源码做符号解析，而不是等 javac 先产出 class。

内置 Kotlin 的实现方式值得说清楚：AGP 9.5.3 的 POM 里有运行时依赖 `org.jetbrains.kotlin:kotlin-gradle-plugin:2.2.10`，也有 `com.google.devtools.ksp:symbol-processing-gradle-plugin:2.2.10-2.0.2`。所以“内置”并没有把 Kotlin 编译器塞进 AGP：它把 KGP 变成 AGP 的运行时依赖，由 AGP 负责注册 Kotlin 编译任务、处理 source set 和 stdlib。你仍然可以显式声明更高的 KGP 版本，只是不能再 apply `kotlin-android` 插件（会和内置支持冲突）。

这里还有一个容易混淆的版本：Gradle 9.9.3 自己内嵌的 Kotlin 是 2.4.21，用于编译 `.gradle.kts` 脚本；你的 app 代码用的是 KGP 2.2.10。两个 Kotlin 版本同时存在，各管一摊。遇到“Kotlin 版本不兼容”的报错，先确认它说的是哪一个。

Java 版本也在这一层决定。`compileOptions` 控制 javac 的 source/target，`kotlinOptions.jvmTarget`（新 DSL 里逐步换成 `compilerOptions.jvmTarget`）控制 Kotlin 的字节码版本。两者不一致时，可能出现“Kotlin 编出的 class 版本高于 javac 目标”的错误。更稳的做法是用 Java toolchain：

```kotlin
java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(17)
    }
}
```

它会让 Gradle 找一个匹配的 JDK，而不是依赖当前 `JAVA_HOME`。

注解处理也在这里。KSP 的任务形如 `kspFreeDebugKotlin`，kapt 的任务形如 `kaptFreeDebugKotlin`；它们跑在编译之前，产出额外的源码或 class。KSP 比 kapt 快，原因是它不做完整的 Kotlin 编译，只做符号处理；但 KSP 需要处理器显式支持，不能直接替换所有 kapt 处理器。

代码编译阶段的常见失败：

- `cannot find symbol: class R`：R.jar 没生成，或者 `buildFeatures.buildConfig` / `resValues` 没开；
- `Duplicate class ... found in modules`：两个依赖带了同一个类，用 `:app:dependencies` 找来源，必要时 `exclude`；
- `Unsupported class file major version`：Gradle 跑的 JDK 和 AGP 要求不一致，AGP 9 要求 JDK 17；
- 注解处理器没跑：KSP/kapt 的配置问题，先看 `kspFreeDebugKotlin` 或 `kaptFreeDebugKotlin` 是否存在；
- Compose 编译报错：Kotlin 2.x 之后 Compose 编译器是独立插件（`org.jetbrains.kotlin.plugin.compose`），版本要和 Kotlin 对齐。

### 4.4 Dex：D8 与 64K 方法数

class 文件不能直接进 APK，要转成 DEX。debug 构建走 D8：

```text
:app:dexBuilderFreeDebug      → 逐 class 转 dex
:app:mergeProjectDexFreeDebug → 合并本模块的 dex
:app:mergeExtDexFreeDebug     → 合并外部依赖的 dex
:app:mergeLibDexFreeDebug     → 合并本地 library 的 dex
:app:mergeDexFreeDebug        → 合成最终 dex
```

示例工程的 debug APK 里有 4 个 dex：

```text
classes.dex   5,073,596 字节（约 4.84 MB）
classes2.dex  14,876 字节
classes3.dex  3,052 字节
classes4.dex  121,716 字节
```

这不是因为开了 multidex（`minSdk` 是 24，已经支持 native multidex）。AGP 会把不同来源的 dex（项目、外部库、混合 scope）分开合并，再打进 APK；单个 dex 接近 64K 方法引用上限时，还会继续拆分。示例工程的 `classes.dex` 里有 27,358 个方法引用：

```bash
dexdump -f classes.dex | grep method_ids_size
# method_ids_size     : 27358
```

离 64K 还有距离，所以 4 个 dex 主要来自合并策略，而不是方法数爆了。这个区别很重要：方法数爆了要开 multidex 或做依赖裁剪；合并策略产生的多 dex 是正常的，不需要处理。

逐 class dexing 是 AGP 3.0 引入的：每个 class 单独产出 dex，再合并。好处是增量，改一个类只重 dex 一个类；代价是中间文件多、合并任务多。你在 `build/intermediates/dex/` 下看到的那些按来源分目录的 `classes.dex`，就是这套机制的产物。

D8 还负责 desugaring。Java 8 的 lambda、默认方法、静态接口方法，在低版本 Android 上需要转成匿名类或 companion class；`coreLibraryDesugaring` 则把 `java.time`、`java.util.stream` 这些库的调用转成兼容实现。示例工程没有开 core library desugaring，所以 `desugarFreeDebugFileDependencies` 只处理了文件依赖，没有引入 `j$` 类。如果开了，APK 里会多出一批 `j$.time.*` 之类的类，D8 的任务参数也会多一个 `--desugared-lib`。

`minSdk` 会影响 dex 的形态：`minSdk` ≥ 21 时可以用 native multidex，不需要 `MultiDexApplication`；`minSdk` < 21 时要走 legacy multidex，AGP 会生成主 dex 列表。示例工程的 `minSdk` 是 24，所以没有这些额外任务。

### 4.5 打包与签名：APK 是一个 zip

`packageFreeDebug` 把 dex、`.ap_`、合并后的清单、assets、native 库打进一个 zip，再做对齐和签名。示例工程的 APK 有 104 个 entry，其中：

```text
AndroidManifest.xml   5,004 字节（二进制 XML）
classes.dex           5,073,596 字节
resources.arsc        54,992 字节
res/...               资源文件
META-INF/CERT.SF      签名文件
```

打包这一层，AGP 用了 `zipflinger`、`apkzlib`、`com.android.builder.internal.packaging.ApkFlinger` 这些实现；签名走 APK Signature Scheme。用 build-tools 里的 `apksigner` 验证：

```text
Verifies
Verified using v1 scheme (JAR signing): false
Verified using v2 scheme (APK Signature Scheme v2): true
```

`minSdk` 是 24，v1 不是必需的；v2 覆盖整个 APK 文件，校验更严格。再跑一次 `zipalign -c -v 4`，能确认所有 entry 都按 4 字节对齐：

```text
Verification successful
```

对齐不是可选项：未对齐的 APK 在部分设备上会因为 `mmap` 失败而无法安装。

v2 签名覆盖整个 APK 文件，包括 zip 的中央目录。这意味着签名之后不能再改 APK：重新 `zipalign`、删一个文件、改一个 entry，都会让 v2 校验失败。CI 里如果有“构建完再往 APK 里塞点东西”的步骤，要么放在签名之前，要么用 `apksigner` 重新签名。v1 签名只覆盖 entry 内容，所以它对“签名后改 zip 结构”稍微宽容一点，但这不是可以依赖的行为。

签名方案有四个版本：

- v1：JAR 签名，逐 entry 校验，兼容性最好，但慢；
- v2：整文件签名，Android 7.0 起支持；
- v3：在 v2 基础上支持密钥轮换；
- v4：配合 `.idsig` 文件，用于增量安装。

AGP 会根据 `minSdk` 选择默认方案，也可以在 `signingConfig` 里显式开关。v4 不是所有场景都需要；它主要服务于 `adb install --incremental` 这类增量安装。

签名配置本身也有坑。示例工程第一次构建时，AGP 尝试创建默认的 `~/.android/debug.keystore`，在受限环境下直接 `AccessDeniedException`。显式配置一个 signingConfig 就能绕开：

```kotlin
android {
    signingConfigs {
        create("labDebug") {
            storeFile = file("lab-debug.keystore")
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
    }
    buildTypes {
        getByName("debug") {
            signingConfig = signingConfigs.getByName("labDebug")
        }
    }
}
```

生产环境当然不能把密码写在构建脚本里，应该从环境变量或 CI 的 secret 注入。这里写出来只是为了说明：debug 构建也会签名，而且默认签名位置在本机用户目录下；CI 容器里没有这个目录时，构建会以“看起来和签名无关”的方式失败。

打包阶段还有几个与体积相关的开关：

- `packaging.jniLibs.useLegacyPackaging`：是否把 `.so` 压缩进 APK；不压缩可以 `mmap`，但 APK 变大；
- `android:extractNativeLibs`：清单里的标志，决定安装时是否解压 native 库；
- `packaging.resources.excludes` / `pickFirsts`：处理重复的 META-INF 文件；
- `dependenciesInfo.includeInApk`：是否在 APK 里写入依赖信息。

这些开关在 debug 和 release 上可以不同。示例工程的 release APK 只有 30 个 entry：资源收缩删掉了不可达资源，R8 删掉了不可达代码，空的资源目录也随之消失。

### 4.6 优化：R8 与资源收缩

release 构建多做了几件事：

```text
:app:minifyPaidReleaseWithR8
:app:convertShrunkResourcesToBinaryPaidRelease
:app:optimizePaidReleaseResources
:app:lintVitalAnalyzePaidRelease
```

R8 把缩减、混淆、优化、dex 合成一步做完；资源收缩则把不可达的资源从 `resources.arsc` 里删掉。示例工程的结果：

| 指标 | debug | release |
|---|---|---|
| APK 体积 | 2,019 KB | 58 KB |
| APK entry 数 | 104 | 30 |
| dex 数量 | 4 | 1 |
| classes.dex | 4.84 MB | 53 KB |
| resources.arsc | 54,992 字节 | 4,872 字节 |
| 产物 | APK | APK + mapping/usage/resources.txt |

R8 的输出不只有 APK：

```text
build/outputs/mapping/paidRelease/
├─ mapping.txt        352 KB   混淆映射，retrace 用
├─ usage.txt          167 KB   被删掉的类与方法
├─ resources.txt      6 KB     每条资源为什么保留或删除
├─ configuration.txt  12.5 KB  合并后的 keep 规则
└─ seeds.txt          5.1 KB   保留的入口
```

`mapping.txt` 比 APK 本身大六倍。线上崩溃栈要还原，必须把这个文件和对应版本的 APK 一起归档；丢了它，混淆后的堆栈基本没法读。R8 还会在 `SourceFile` 属性里写入 `r8-map-id-<MAP_ID>`（AGP 8.12 起），Logcat 可以据此自动找映射文件。

R8 full mode 从 AGP 8.0 起默认开启，keep 规则比 ProGuard 兼容模式更严格。升级时如果 release 崩溃而 debug 正常，先看 `usage.txt` 和 `configuration.txt`，再看是不是漏了 keep 规则。`-keep class A` 在 AGP 9 的 strict full mode 下不再隐含保留默认构造器，需要显式写 `-keep class A { <init>(); }`。

资源收缩依赖代码收缩。`shrinkResources = true` 只有在 `minifyEnabled = true` 时才生效；单独开资源收缩，AGP 会警告并忽略。资源收缩的判定依据是 R8 的引用图：`resources.txt` 里会写清楚每条资源是“reachable from dex”还是“not reachable”。示例工程里 `string:variant_name` 是可达的，因为 `MainActivity` 里用了 `R.string.variant_name`；一批 `attr:*` 是不可达的，于是被删掉。

Release 构建还会跑 `lintVital`。它只检查会导致运行时崩溃的 lint 规则，比完整 lint 快，通常在 `assembleRelease` 里自动触发。如果 CI 上 release 构建莫名多出十几秒，先看 `lintVitalAnalyze*` / `lintVitalReport*` 有没有在跑。

![同一个 classes 目录，两条去 dex 的路](/images/android-gradle-plugin/07-r8.webp)

> debug 与 release 的分叉。R8 的产物里，mapping.txt 比 APK 大得多，这是发布流程必须归档它的原因。

### 4.7 APK 与 AAB：同一条管线的两种封装

`assembleFreeDebug` 产出 APK；`bundleFreeRelease` 产出 AAB。两者的前半段走同一套阶段：清单、资源、代码、Dex 的逻辑相同，具体任务名在最后一段分叉。

APK 是一个可以直接安装的 zip；AAB 不是。AAB 里按 module 组织（base、feature），清单是 proto 格式，资源是 `resources.pb`，还带一份 BundleConfig。Google Play 收到 AAB 后，用 bundletool 按设备配置生成 split APK；本地可以用 `bundletool build-apks` 做同样的事。

这个差异带来两个实际后果。一个后果是 AAB 的体积不等于用户下载的体积：Play 只下发设备需要的 density、ABI、语言资源。另一个后果是调试链路更长，你不能 `adb install` 一个 `.aab`，要先转成 APK 集。示例工程只跑了 APK，但 `bundleFreeRelease` 这套任务是存在的，任务名与 `assemble` 平行。

`BundleConfig` 控制拆分粒度：

```kotlin
android {
    bundle {
        language { enableSplit = true }
        density { enableSplit = true }
        abi { enableSplit = true }
    }
}
```

关掉某一项，对应的资源就会打进 base module，所有设备都下载。这不是“越小越好”的开关：拆得太细会增加 Play 的组装复杂度，也可能让某些设备拿到不完整的资源。默认值通常是合理的，除非你有明确的按需下发策略。

### 一张表

| 阶段 | 关键任务 | 工具 | 主要产物 | 常见失败 |
|---|---|---|---|---|
| 清单 | `processFreeDebugMainManifest` | ManifestMerger2 | `merged_manifest/.../AndroidManifest.xml` | merger failed、属性冲突 |
| 资源编译 | `mergeFreeDebugResources` | AAPT2 compile | `merged_res/.../*.flat` | 资源名非法、属性缺失 |
| 资源链接 | `processFreeDebugResources` | AAPT2 link | `.ap_`、`R.jar`、`R.txt` | aapt2 link 报错 |
| 代码 | `compileFreeDebugKotlin`、`compileFreeDebugJavaWithJavac` | kotlinc / javac | `classes/` | 找不到 R、duplicate class |
| Dex | `dexBuilderFreeDebug`、`merge*Dex` | D8 | `dex/.../classes*.dex` | 64K 方法数、重复类 |
| 打包 | `packageFreeDebug` | zipflinger / apkzlib | `app-free-debug.apk` | 签名、对齐、v2 校验 |
| 优化 | `minifyPaidReleaseWithR8` | R8 | APK + mapping | keep 规则、missing class |

## 5. API 为什么长这样

AGP 的 API 不是一次设计出来的。它被三次压力推着走：增量、缓存、IDE 同步。理解这三次压力，比背 API 名字有用。

![十年，两次换轨](/images/android-gradle-plugin/08-history.webp)

> 上面是扩展点的演化，下面是构建性能的演化。两条线不是平行的：每一次性能架构的变化，都会淘汰一批旧的扩展点。

### 2015：Transform API

AGP 1.5（2015 年 11 月）引入 Transform API，允许第三方插件在 class 转 dex 之前修改字节码。它的设计在发布说明里写得很清楚：

- transform 注册在全局，对所有 variant 生效；
- 可以作用于当前工程、子工程、外部依赖；
- 多个 transform 的执行顺序由注册顺序决定，第三方插件无法控制；
- 不涉及任务连线，AGP 自己安排。

这套设计在 2015 年是合理的：当时构建规模小，字节码插桩是刚需，先让插件能改 class 最重要。但它有三个结构性问题：全局注册意味着“一个变体出问题，所有变体都受影响”；没有产物语义意味着 AGP 无法判断 transform 的输入输出；不能控制顺序意味着插件之间靠约定，而不是靠依赖。

### 2017：3.0 与变体感知

AGP 3.0（2017 年 10 月）是一次大改：Gradle 4.1，AAPT2 默认开启，逐 class dexing，变体感知的依赖管理，`implementation` / `api` 替代 `compile`。发布说明里给了一组数字：约 130 个模块的骨架工程，配置时间从 2 分钟降到 2.5 秒，单行 Java 改动从 2 分 15 秒降到 6.4 秒。

这组数字来自一个“没有代码和资源、只有大量模块和外部依赖”的骨架工程，不能直接套到真实项目上。但它说明了一件事：构建性能的瓶颈不只在编译，还在配置和任务图。AGP 3.0 的很多设计，都是围绕“让不相关的模块不参与”展开的。

### 2020–2023：Variant API 与 Transform 的退场

AGP 4.1 / 4.2 开始孵化新的 Variant API，7.0（2021 年 7 月）稳定，同时把 JDK 要求提到 11。新的 API 把扩展点从“任务”移到“变体 + 产物”：

- `androidComponents.onVariants` 拿到 `Variant` 对象，读属性、写属性；
- `variant.sources` 挂生成的源目录；
- `variant.artifacts` 读、替换、追加、转换中间产物；
- `variant.instrumentation` 用 ASM 做字节码插桩。

7.2 把 Transform API 标记为弃用，8.0 直接删除。官方 API 更新页给的理由很直接：使用 Transform API 的项目会迫使 AGP 走一条优化程度更低的构建流程，导致构建时间大幅回退；而且 Transform API 很难和 Gradle 的其他特性组合。

替换被拆成三套按用例划分的接口：

- 改字节码 → Instrumentation API（`AsmClassVisitorFactory`）；
- 加生成的 class → Artifacts API 的 `ScopedArtifact.CLASSES`；
- 做全量分析 → `Artifacts.forScope(...).toTransform(...)`。

这套拆分的目标是让每个用例都有明确的输入输出，从而能被增量、缓存和并行调度；“更优雅”只是副作用。

### 2023：8.0 的默认值

AGP 8.0（2023 年 4 月）除了删 Transform，还改了一批默认值：

- `namespace` 必填，`package` 从清单里退场；
- `BuildConfig` 默认不生成；
- `nonTransitiveRClass` 默认开启；
- R8 full mode 默认开启；
- 缺少 class 时 R8 直接报错，而不是警告。

这些默认值在 8.x 上一直生效，很多“升级 AGP 后编译不过”的问题，根源都在这里。

### 2026：9.0 与 10.0

AGP 9.0（2026 年 1 月）把新 DSL 接口变成唯一实现，旧的 `BaseExtension` 和 `applicationVariants` 不再默认暴露；内置 Kotlin 默认开启，KGP 2.2.10 成为运行时依赖；同时改了一批默认值：

| 属性 | 8.13 | 9.0 | 影响 |
|---|---|---|---|
| `android.newDsl` | false | true | 旧 DSL / 旧 Variant API 默认不可用 |
| `android.builtInKotlin` | false | true | 不用再 apply `kotlin-android` |
| `android.uniquePackageNames` | false | true | library 包名必须唯一 |
| `android.useAndroidX` | false | true | 默认使用 AndroidX |
| `android.sdk.defaultTargetSdkToCompileSdkIfUnset` | false | true | 未设置 targetSdk 时跟随 compileSdk |
| `android.enableAppCompileTimeRClass` | false | true | app 的 R 不再 final |
| `android.r8.optimizedResourceShrinking` | false | true | 资源收缩并入 R8 |
| `android.r8.strictFullModeForKeepRules` | false | true | keep 规则更严格 |
| `android.defaults.buildfeatures.resvalues` | true | false | 需要显式 `buildFeatures.resValues = true` |

AGP 10.0 计划在 2026 年末完成向纯 lazy 模型的迁移：所有属性用 `Provider` / `Property`，任务图可以在 configuration cache 中序列化，多工程可以并行配置（project isolation）。到那时，`android.newDsl` 和 `android.builtInKotlin` 这两个逃生门会被移除。

还有一条对插件作者影响更大的变化：AGP 10 计划把 `com.android.tools.build:gradle` 里的内部类对插件编译隐藏，只暴露 `gradle-api`。现在还能 `import com.android.build.gradle.internal.*` 的代码，到那时会编译失败；而且没有“手动加依赖”的绕法。这不是突然收紧，而是把 7.0 以来“公开 API / 内部实现”的边界真正落到编译期。

### 三代扩展点的差别

把 1.5、7.0、9.0 三个时间点放在一起，会发现扩展点的抽象层次变了三次：

| 年代 | 扩展点 | 作用对象 | 输入输出 | 能否增量 |
|---|---|---|---|---|
| 1.5 | Transform | 整批 class | 隐式 | 很难 |
| 7.0 | Variant API + Artifacts | 变体、产物 | 显式 | 可以 |
| 9.0 | 纯 lazy 的 Variant API | 变体、产物、任务图 | 显式 + 惰性 | 可以，且可缓存 |

第一代是“给你一个口子，你自己改”；第二代是“给你变体和产物，你声明要做什么”；第三代是“连声明本身都延迟到需要时才计算”。每往下一代，插件能做的事情更受约束，但构建系统能做的优化更多。

### 弃用策略

AGP 的弃用策略是“大版本内保留，下一个大版本移除”。官方文档写得很明确：在 AGP 7.0 弃用的 API，7.x 仍然可用但会警告，8.0 删除。这解释了为什么升级 AGP 大版本时总会遇到一批“昨天还能编译”的插件：它们不是坏了，是被移除了。

对插件作者来说，这意味着两件事：不要依赖 `com.android.build.gradle.internal.*`，它在任何版本都可能变；尽量依赖 `gradle-api` 里的公开接口，它们的生命周期有承诺。

## 6. 写一个 AGP 插件

下面这个插件做三件事，正好覆盖 Variant API 的三个主要挂载点：

1. 给每个变体写一个 `BuildConfig` 字段和一个 `resValue`；
2. 生成一个 Java 源文件，挂进编译；
3. 在合并后的清单里插入一条 `meta-data`。

### 6.1 放在哪里

三种常见位置：

- `buildSrc/`：Gradle 内置的构建逻辑目录，自动编译、自动进 classpath。简单，但每次改动都会让整个构建的配置缓存失效，大项目里代价高。
- `build-logic/`（included build）：把插件当成一个独立工程，用 `includeBuild("build-logic")` 引入。配置缓存友好，可以单独测试，推荐。
- 独立仓库 + 发布：给多个项目复用，需要发布到 Maven，插件使用者只依赖 `gradle-api`。

示例工程用第二种。`settings.gradle.kts`：

```kotlin
pluginManagement {
    repositories { google(); mavenCentral(); gradlePluginPortal() }
    includeBuild("build-logic")
}
```

`build-logic/build.gradle.kts`：

```kotlin
plugins {
    `kotlin-dsl`
    `java-gradle-plugin`
}

dependencies {
    implementation("com.android.tools.build:gradle-api:9.5.3")
}

gradlePlugin {
    plugins {
        create("variantInventory") {
            id = "com.example.inventory"
            implementationClass = "com.example.buildlogic.VariantInventoryPlugin"
        }
    }
}
```

`java-gradle-plugin` 负责生成 plugin marker，`kotlin-dsl` 提供 Kotlin DSL 的扩展函数（比如 `tasks.register<T>`）。`gradle-api` 用 `implementation`，因为 `build-logic` 在构建内运行，AGP 的实现在运行时由主工程提供。

### 6.2 三个挂载点

插件的骨架：

下面只保留核心调用；完整 import、两个 Task 类的实现，以及 build-logic 的配置在 `research/C-lab.md` 里。`tasks.register<T>` 来自 `org.gradle.kotlin.dsl.register`，忘了这个 import 会得到一个“没有这个函数”的编译错误。

```kotlin
abstract class VariantInventoryPlugin : Plugin<Project> {

    override fun apply(project: Project) {
        project.plugins.withId("com.android.application") {
            val android = project.extensions
                .getByType(ApplicationAndroidComponentsExtension::class.java)

            android.onVariants { variant ->
                // 1. BuildConfig + resValue
                variant.buildConfigFields?.put(
                    "VARIANT_NAME",
                    BuildConfigField("String", "\"${variant.name}\"", "from the Variant API")
                )
                variant.resValues.put(
                    variant.makeResValueKey("string", "variant_name"),
                    ResValue(variant.name)
                )

                // 2. 生成源目录
                val stampTask = project.tasks.register<GenerateVariantStampTask>(
                    variant.computeTaskName("generate", "VariantStamp")
                ) {
                    variantName.set(variant.name)
                    buildType.set(variant.buildType ?: "none")
                }
                variant.sources.java?.addGeneratedSourceDirectory(stampTask) { it.outputDir }

                // 3. 转换合并后的清单
                val manifestTask = project.tasks.register<StampManifestTask>(
                    variant.computeTaskName("stamp", "Manifest")
                ) {
                    variantName.set(variant.name)
                }
                variant.artifacts.use(manifestTask)
                    .wiredWithFiles({ it.inputManifest }, { it.outputManifest })
                    .toTransform(SingleArtifact.MERGED_MANIFEST)
            }
        }
    }
}
```

![插件只做三件事：读变体、接线、交产物](/images/android-gradle-plugin/09-hooks.webp)

> 左边是插件骨架，右边是三个挂载点对应的产物。虚线不是调用关系，是“这段代码最终写到了哪个文件”。

`withId("com.android.application")` 很重要。不要在插件里直接 `project.pluginManager.apply("com.android.application")`，也不要假设 AGP 已经应用；`withId` 会在插件被应用时回调，顺序由 Gradle 保证。
`onVariants` 是配置阶段的回调。它拿到的 `Variant` 对象上的属性是 `Property` / `MapProperty`，可以读、可以设，但不要在配置阶段 `get()`。上面三个挂载点分别对应三种惰性连接：

**BuildConfig 与 resValue。** 这两个值会被 AGP 带去生成任务，最终写成 `BuildConfig.java` 和 `values.xml`。注意 AGP 9 的 `resValues` 默认关闭，模块里需要开：

```kotlin
android {
    buildFeatures {
        buildConfig = true
        resValues = true
    }
}
```

第一次构建时如果只开了 `buildConfig`，`R.string.variant_name` 会编译失败；这正是示例工程踩过的坑。

**生成源目录。** `sources.java.addGeneratedSourceDirectory(task) { it.outputDir }` 做两件事：把任务的输出目录注册为这个变体的 Java 源目录；让 AGP 自动把任务接到编译任务之前。输出目录的位置由 AGP 决定（`build/generated/java/generateFreeDebugVariantStamp/`），你不需要自己拼路径。

任务本身：

```kotlin
abstract class GenerateVariantStampTask : DefaultTask() {

    @get:Input abstract val variantName: Property<String>
    @get:Input abstract val buildType: Property<String>
    @get:OutputDirectory abstract val outputDir: DirectoryProperty

    @TaskAction
    fun generate() {
        val dir = outputDir.get().asFile.resolve("com/example/app")
        dir.mkdirs()
        dir.resolve("VariantStamp.java").writeText(
            """
            package com.example.app;

            public final class VariantStamp {
                public static final String VARIANT = "${variantName.get()}";
                public static final String BUILD_TYPE = "${buildType.get()}";
            }
            """.trimIndent()
        )
    }
}
```

**清单转换。** `variant.artifacts.use(task).wiredWithFiles(input, output).toTransform(SingleArtifact.MERGED_MANIFEST)` 是 Artifacts API 的标准写法：

- `use(task)` 把任务接进产物管线；
- `wiredWithFiles` 把任务的输入输出属性接到 AGP 的产物上；
- `toTransform` 表示“用我的输出替换这个产物”。

AGP 会安排任务顺序，让 `stampFreeDebugManifest` 跑在 `processFreeDebugMainManifest` 之后、`processFreeDebugManifestForPackage` 之前。你不需要知道这两个任务的名字，也不需要手动 `dependsOn`。

转换任务：

```kotlin
abstract class StampManifestTask : DefaultTask() {

    @get:Input abstract val variantName: Property<String>
    @get:InputFile abstract val inputManifest: RegularFileProperty
    @get:OutputFile abstract val outputManifest: RegularFileProperty

    @TaskAction
    fun stamp() {
        val source = inputManifest.get().asFile.readText()
        val marker = """        <meta-data android:name="lab.variant" android:value="${variantName.get()}" />"""
        outputManifest.get().asFile.writeText(
            source.replace("</application>", "$marker\n    </application>")
        )
    }
}
```

### 6.3 除了 onVariants，还有两个回调

`AndroidComponentsExtension` 提供三个按顺序执行的变体回调：

- `finalizeDsl { }`：DSL 已经解析完，但变体还没创建。适合改 DSL 对象，比如批量添加 buildType、改默认值。
- `beforeVariants { }`：变体即将创建，可以决定要不要、改 `minSdk`、`enable` 这类会影响任务图的属性。
- `onVariants { }`：变体和产物已经确定，只能改属性、接产物，不能改变体的数量。

一个常见的用例是“只给 release 加某个 buildConfig 字段”：

```kotlin
androidComponents {
    onVariants(selector().withBuildType("release")) { variant ->
        variant.buildConfigFields?.put("IS_RELEASE", BuildConfigField("boolean", "true", null))
    }
}
```

`selector()` 支持按 name、buildType、flavor 过滤。它在配置阶段执行，不要在这里做耗时操作；它跑在每个变体上，40 个变体就是 40 次。

`finalizeDsl` 适合做“项目级约定”，比如统一 Java 版本：

```kotlin
androidComponents {
    finalizeDsl { extension ->
        extension.compileOptions.sourceCompatibility = JavaVersion.VERSION_17
        extension.compileOptions.targetCompatibility = JavaVersion.VERSION_17
    }
}
```

### 6.4 验证产物

构建完成后，三处输出可以直接打开看：

```text
build/generated/source/buildConfig/free/debug/com/example/app/BuildConfig.java
build/generated/java/generateFreeDebugVariantStamp/com/example/app/VariantStamp.java
build/intermediates/merged_manifest/freeDebug/stampFreeDebugManifest/AndroidManifest.xml
```

第一处包含 `VARIANT_NAME = "freeDebug"`；第二处包含 `VariantStamp.VARIANT`；第三处的 `<application>` 末尾多了一条 `meta-data`。三处都对上，说明三个挂载点都真的生效了，而不只是“插件没报错”。

### 6.5 让任务可缓存

自定义任务要参与增量构建和 build cache，需要满足几个条件：

- 所有输入用 `@Input`、`@InputFile`、`@InputFiles` 声明；
- 所有输出用 `@OutputFile`、`@OutputDirectory` 声明；
- 不要在 `@TaskAction` 里读 `project`、`System.getenv()`、当前时间这些 Gradle 看不到的东西；需要的话，用 `@Input` 显式声明；
- 需要跨机器复用时加 `@CacheableTask`。

`@CacheableTask` 不是越多越好。它要求任务的输出完全由输入决定；如果任务读了网络、随机数或本机路径，缓存会返回错误的结果。示例里的两个任务都是纯函数式的：输入是字符串和文件内容，输出是确定的文件，所以可以安全地加 `@CacheableTask`。

Configuration cache 还有一条额外规则：任务在执行期不能访问 `project`。上面的任务只用了 `Property` 和 `RegularFileProperty`，没有捕获 `Project`，所以能通过。很多老插件在这里失败，报错是 `invocation of 'Task.project' at execution time is unsupported`。

### 6.6 测试

Gradle 的 TestKit 可以跑功能测试：

```kotlin
class VariantInventoryPluginTest {

    @get:Rule
    val tempDir = TemporaryFolder()

    @Test
    fun `plugin writes build config field`() {
        val runner = GradleRunner.create()
            .withProjectDir(tempDir.root)
            .withPluginClasspath()
            .withArguments(":app:assembleFreeDebug", "--stacktrace")

        assertEquals(TaskOutcome.SUCCESS, runner.build().task(":app:assembleFreeDebug")?.outcome)
    }
}
```

`withPluginClasspath()` 依赖 `java-gradle-plugin` 生成的插件元数据；这也是为什么 `build-logic` 里要 apply 它。真实项目里还要准备一个最小 Android 工程作为测试夹具，否则 AGP 找不到 SDK。

## 7. 读构建：从哪里下手

构建慢的时候，先分清慢在配置还是执行，再决定改哪里。示例工程的 profile 数据：

| 阶段 | 耗时 | 说明 |
|---|---|---|
| 启动 JVM / Gradle | 6.507s | 无 daemon 时的固定开销 |
| 配置 | 3.565s | 解析脚本、创建 Variant、注册 Task |
| 执行 | 2.002s | 真正跑任务 |
| 总计 | 13.670s | 一次 clean build |

这张表来自一次 `--no-daemon --profile` 的 clean build，所以启动项占了 6.5 秒；用 daemon 时这一项会小很多，配置与执行的比例基本不变。

在这个最小工程里，配置比执行还慢。真实项目里配置阶段的绝对耗时更大，只是被更长的执行时间盖住了。打开 configuration cache 之后，第二次构建直接复用任务图，整次调用降到 1 秒左右，日志里会多一行 `Configuration cache entry reused.`。

![构建慢，先分清慢在哪一段](/images/android-gradle-plugin/10-diagnose.webp)

> 左边是 profile 的四段耗时；右边是六个常用命令；底部是六条常见报错的第一现场。

### 六个命令

| 命令 | 用途 | 什么时候用 |
|---|---|---|
| `--dry-run` | 只打印任务图，不执行 | 确认 AGP 到底排了哪些任务 |
| `--profile` | 生成 HTML 报告到 `build/reports/profile/` | 看启动 / 配置 / 执行各花多久 |
| `--scan` | 上传 Build Scan | 任务、依赖、缓存命中一起看 |
| `buildEnvironment` | 打印插件与构建脚本 classpath | 确认 AGP 是从哪来的 |
| `dependencyInsight` | 解释某个依赖为什么是这个版本 | 冲突、约束、传递依赖 |
| `--info` / `--stacktrace` | 打开工具命令行与完整堆栈 | AAPT2、R8、Kotlin 的真实参数 |

`--profile` 给的是阶段级时间；`--scan` 给的是任务级时间线。两者不能互相替代。排查“为什么这个任务每次都跑”，`--scan` 更直接；排查“为什么配置要 20 秒”，`--profile` 的 Configuration 表更直接。

### 一段排查顺序

遇到“构建变慢了”，我会按这个顺序走：

1. `--profile` 看阶段比例。配置占比高，先查脚本和插件；执行占比高，先查任务。
2. 打开 `--scan`，看任务时间线。找出最慢的 10 个任务，确认它们是必须的，还是被某个依赖误触发的。
3. 看 `FROM-CACHE` 和 `UP-TO-DATE` 的比例。比例低，说明输入不稳定或缓存没命中。
4. 如果某个任务每次都跑，看它的输入注解；常见原因是读了时间戳、环境变量、绝对路径。
5. 如果配置阶段慢，打开 configuration cache，能复用就复用；不能复用，看报错里提到的插件。
6. 最后才考虑改构建脚本。多数“构建优化”的收益在依赖治理和模块划分，不在脚本里的几行 `doLast`。

### 常见报错

| 报错 | 第一现场 | 处理 |
|---|---|---|
| `Namespace not specified` | `android { namespace }` | AGP 8.0 起必填，写在模块脚本里 |
| `Plugin [id: 'com.android.application'] was not found` | `pluginManagement.repositories` | 补 `google()`，核对版本 |
| `Manifest merger failed` | 合并后的清单 | `tools:replace` / `tools:selector` |
| `Duplicate class ... found in modules` | `:app:dependencies` | 找重复来源，`exclude` 或统一版本 |
| `Configuration cache problems` | 任务执行期访问 `project` | 改成 `Property` / `Provider` |
| `Unsupported class file major version` | Gradle 的 JVM | AGP 9 要求 JDK 17 |

还有一类报错不在表里：`AAPT2 error`。它通常只给一行“资源编译失败”，真正的信息在前面或后面的 `--info` 日志里。打开 `--info`，找到 AGP 调 `aapt2` 的那条命令行，手动跑一遍，错误会清楚得多。

### 配置缓存为什么难

Build cache 和 configuration cache 经常被混为一谈，但它们缓存的不是同一层东西：

| | Build cache | Configuration cache |
|---|---|---|
| 缓存内容 | 任务的输出 | 任务图 + 解析后的输入 |
| 粒度 | 单个任务 | 整次构建 |
| 命中后 | 跳过这个任务的执行 | 跳过整个配置阶段 |
| 失效条件 | 任务输入变化 | 构建脚本、插件、输入变化 |
| 跨机器 | 可以，配合远端缓存 | 一般只在本机复用 |

一个典型的组合是：第一次构建配置 + 执行，第二次构建命中 configuration cache（不配置），再按 task 输入决定哪些任务命中 build cache。两者都命中时，才会出现“几秒钟完成一次构建”。

具体来说，configuration cache 会把任务图和解析后的输入序列化到磁盘，下次直接复用。代价是对构建脚本的要求很严：

- 不要在配置阶段直接读环境变量、系统属性、文件内容；用 `providers` 显式声明，或挪到任务里；
- 不要在任务执行期访问 `project`；
- 尽量不用 `afterEvaluate` 做“晚点再决定”的配置；
- 不要在配置阶段创建线程、读网络。

AGP 9 本身已经支持 configuration cache，但第三方插件不一定。日志里的 `Configuration cache problems` 会列出具体是哪个插件、哪个任务，按提示改，通常比关掉配置缓存更划算。

## 8. 版本、兼容与升级

AGP 的版本不是孤立数字，它同时约束 Gradle、JDK、Build Tools、Kotlin Gradle Plugin 和 compileSdk。官方兼容表按 AGP 版本给最小值，下面是从各版本 release notes 里整理的关键行：

| AGP | Gradle | JDK | Build Tools | max API | KGP |
|---|---|---|---|---|---|
| 1.0（2014-12） | 2.2.1 | — | 21.1.1 | — | — |
| 3.0（2017-10） | 4.1 | — | 26.0.2 | — | — |
| 7.0（2021-07） | 7.0.2 | 11 | 30.0.2 | 31 | — |
| 8.0（2023-04） | 8.0 | 17 | 30.0.3 | 33 | — |
| 8.13（2025） | 8.13 | 17 | 35.0.0 | 36.1 | — |
| 9.0（2026-01） | 9.1.0 | 17 | 36.0.0 | 36.1 | 2.2.10 |
| 9.5（2026-10） | 9.6.0 | 17 | 36.0.0 | 37 | 2.2.10 |

空白不是“不支持”，而是本文没有逐项核对；以官方兼容表为准。9.5 这一行是示例工程实际使用的组合，Build Tools 36.0.0、compileSdk 36、JDK 17.0.21。

![版本不是数字，是一组约束](/images/android-gradle-plugin/11-versions.webp)

> 左边是 AGP 与 Gradle、JDK、Build Tools 的约束；右边是 AGP 9.0 改掉的默认值。

### 升级顺序

1. 先升 Gradle wrapper。AGP 会检查最低 Gradle 版本，版本不够时错误信息很明确。
2. 再升 AGP。用 Android Studio 的 AGP Upgrade Assistant，它会同时改 DSL、依赖和 Gradle 版本。
3. 再升 KGP / KSP。AGP 9 自带 KGP 2.2.10；要更高版本，在顶层 `buildscript` 里显式声明。
4. 最后处理 DSL 与插件 API 的弃用警告。`--warning-mode all` 会列出所有弃用点。

AGP 9 提供了两个临时逃生门：

```properties
# 旧 DSL / 旧 Variant API
android.newDsl=false

# 关闭内置 Kotlin
android.builtInKotlin=false
```

它们会在 AGP 10 被移除。用它们的目的应该是“先升上去，再逐个模块修”，而不是长期保留。AGP 9.4 起还支持按模块 opt-out（`android.newDsl.optOut=:lib`），适合多模块项目分批迁移。

### Kotlin 的三个版本

升级时容易把三个 Kotlin 版本混在一起：

- Gradle 内嵌的 Kotlin：9.9.3 自带 2.4.21，用于编译 `.gradle.kts`；
- KGP：AGP 9.5.3 运行时依赖 2.2.10，用于编译 app 代码；
- KSP：AGP 9.5.3 依赖 `2.2.10-2.0.2`，需要和 KGP 对齐。

报错里的 “Kotlin version” 指的是哪一个，决定了你要改哪个版本。改 `kotlin("android")` 的版本不会影响 Gradle 脚本；改 Gradle 版本也不会自动改 KGP。

### compileSdk、targetSdk、minSdk

这三个值经常被混用：

- `compileSdk` 决定编译时能看到哪些 API，影响 `android.jar` 的版本；
- `targetSdk` 决定运行时的行为兼容级别，影响系统对你的应用的“新特性默认值”；
- `minSdk` 决定最低支持的设备，影响 dex 形态、签名方案、desugaring。

AGP 9.0 把 `targetSdk` 的默认值改成了跟随 `compileSdk`（`android.sdk.defaultTargetSdkToCompileSdkIfUnset`），以前是跟随 `minSdk`。这个改动会让“忘了写 targetSdk”的项目在升级后行为变化，最好显式写死。

### JDK 与 toolchain

AGP 9 要求 JDK 17 运行 Gradle。注意这是“运行 Gradle 的 JDK”，不是“编译 Java 源码的版本”。源码的 Java 版本由 `compileOptions` 和 `kotlinOptions` 决定，可以低于 17。用 toolchain 可以把两者分开：

```kotlin
java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(17)
    }
}
```

这样 Gradle 会找一个 17 的 JDK 来编译，而不依赖启动 Gradle 的那个 JDK。多 JDK 环境下，这比设 `JAVA_HOME` 稳。

JDK 不匹配的报错通常不直接写“JDK 不对”。常见的有：

```text
Unsupported class file major version 61
Could not determine java version from '17.0.21'
```

第一条里的 61 是 Java 17 的 class 文件版本；看到它，先确认 Gradle 跑在哪个 JDK 上，而不是去改 `compileOptions`。第二条通常来自一个只认旧版本号的工具（比如旧版 Gradle 或旧版 Android Studio 的 JDK 探测），升级工具比改项目快。

## 9. 尾声：构建系统也是产品的一部分

构建时间、APK 体积、安装包结构，最终都会变成用户体验的一部分：下载要多久、安装占多少空间、冷启动能不能在 400 毫秒内出首帧。AGP 不直接决定这些，但它决定了这些东西是怎么被生产出来的。

理解 AGP 的收益不在于背出 46 个任务名，而在于：

- 构建报错时，知道先看 Gradle 还是 AGP；
- 构建变慢时，知道先看配置还是执行；
- 写插件时，知道该挂在 `onVariants`、`sources` 还是 `artifacts`；
- 升级版本时，知道哪些默认值变了、哪些 API 要被删。

AGP 的边界也很清楚：它不替你决定模块怎么分、依赖怎么治理、CI 缓存怎么配。它只负责把 Android 的构建语义翻译成一张可缓存、可增量的任务图。剩下的，仍然是工程决策。

如果把构建当成产品的一部分，它也需要指标：干净构建多长时间、增量构建多长时间、缓存命中率多少、APK 多大、entry 多少个、release 的 mapping 有没有归档。没有这些数字，“构建优化”只能靠感觉；有了这些数字，AGP 的任务图和缓存机制才有地方落地。

这篇博客没有覆盖 NDK、Compose、KMP、动态特性的完整链路；AAB 也只讲了它和 APK 的分叉。它们各自都能再写一篇。但六段管线的骨架是同一套：清单、资源、代码、Dex、打包、优化；变体和任务的命名规则也是同一套。把这套骨架记住，剩下的部分可以按需展开。

## 附：版本速查

| 组件 | 示例工程版本 | 备注 |
|---|---|---|
| AGP | 9.5.3 | `com.android.tools.build:gradle` |
| Gradle | 9.9.3 | AGP 9.5 最低要求 9.6.0 |
| JDK | 17.0.21 | AGP 9 最低要求 17 |
| Build Tools | 36.0.0 | AGP 9.5 最低要求 36.0.0 |
| compileSdk | 36 | max API 37 |
| minSdk | 24 | v1 签名非必需 |
| KGP | 2.2.10 | AGP 9.5 运行时依赖 |
| R8 | 9.5.29 | 来自 mapping.txt 的 compiler_version |

## 附：命令速查

```bash
# 看任务图
./gradlew :app:assembleFreeDebug --dry-run

# 看阶段耗时
./gradlew :app:assembleFreeDebug --profile

# 看某个变体的依赖
./gradlew :app:dependencies --configuration paidReleaseRuntimeClasspath

# 看某个依赖为什么是这个版本
./gradlew :app:dependencyInsight --dependency kotlin-stdlib \
  --configuration paidReleaseRuntimeClasspath

# 看插件与构建脚本 classpath
./gradlew buildEnvironment

# 打开配置缓存
# gradle.properties: org.gradle.configuration-cache=true
./gradlew :app:assembleFreeDebug

# 强制重跑（排除缓存干扰）
./gradlew :app:assembleFreeDebug --rerun-tasks --no-build-cache
```

## 参考资料

- [Android Gradle plugin 9.5 release notes](https://developer.android.com/build/releases/agp-9-5-0-release-notes)
- [Android Gradle plugin 9.0 release notes](https://developer.android.com/build/releases/agp-9-0-0-release-notes)
- [Android Gradle plugin 8.0 release notes](https://developer.android.com/build/releases/agp-8-0-0-release-notes)
- [Android Gradle plugin 7.0 release notes](https://developer.android.com/build/releases/agp-7-0-0-release-notes)
- [Android Gradle plugin 3.0 release notes](https://developer.android.com/build/releases/agp-3-0-0-release-notes)
- [Android Gradle plugin 1.5 release notes](https://developer.android.com/build/releases/agp-1-5-0-release-notes)
- [Extend the Android Gradle plugin](https://developer.android.com/build/extend-agp)
- [AGP API updates（Transform API 移除与替代）](https://developer.android.com/studio/releases/gradle-plugin-api-updates)
- [AGP DSL/API migration roadmap](https://developer.android.com/build/releases/gradle-plugin-roadmap)
- [Configure build variants](https://developer.android.com/studio/build/build-variants)
- [Merge multiple manifest files](https://developer.android.com/studio/build/manage-manifests)
- [AAPT2](https://developer.android.com/tools/aapt2)
- [D8](https://developer.android.com/tools/d8)
- [Shrink, obfuscate, and optimize your app](https://developer.android.com/build/shrink-code)
- [Gradle：Build Lifecycle](https://docs.gradle.org/current/userguide/build_lifecycle.html)
- [Gradle：Plugins](https://docs.gradle.org/current/userguide/plugins.html)
- [Gradle：Configuration Cache](https://docs.gradle.org/current/userguide/configuration_cache.html)
- [Gradle：Incremental Build](https://docs.gradle.org/current/userguide/incremental_build.html)
- [Google Maven：AGP 9.5.3 POM](https://dl.google.com/dl/android/maven2/com/android/tools/build/gradle/9.5.3/gradle-9.5.3.pom)
- [Google Maven：com.android.application marker POM](https://dl.google.com/dl/android/maven2/com/android/application/com.android.application.gradle.plugin/9.5.3/com.android.application.gradle.plugin-9.5.3.pom)
