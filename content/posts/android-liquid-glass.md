---
title: 液态玻璃（Liquid Glass）的原理与 Android 实现
dek: 一阶光学近似与 AGSL 透镜实现
excerpt: Apple 公开了 Liquid Glass 的外观和 API，着色器没有公开。文章先用几何光学的一阶近似解释背景为什么会被弯折、厚度变化怎样变成屏幕上的位移，再按 Kyant 的 AndroidLiquidGlass 2.0.2 源码，把圆角矩形 SDF、边缘法线、位移剖面和七点色散逐项对到 Compose 与 AGSL 上。
date: 2026-12-16
time: 22:26
minutes: 45
tag: Android
hot: true
note: 文中 iOS 行为以 2026 年 12 月 Apple 的公开文档与 WWDC 内容为准；Android 实现以 AndroidLiquidGlass 2.0.2 源码为准。09 号对比图是按着色器公式离线复算的结果，不是真机截图。
---
![封面：液态玻璃（Liquid Glass）的原理与 Android 实现](/images/android-liquid-glass/00-cover.webp)

Liquid Glass 是 Apple 在 2025 年 6 月 WWDC25 上发布的界面材质，随 iOS 26、iPadOS 26、macOS Tahoe 26、watchOS 26 与 tvOS 26 一起推出，2026 年的 iOS 27 又对它的背景扩散、边缘对比度和用户可调范围做了调整。Apple 把它放在控件与导航所在的“功能层”，让它浮在内容层上方：材质会弯折、塑形并汇聚背后的光，随背景调整明暗与色调，在按压时从内部发光。

Apple 公开了材质的外观、分层、交互规则和 API，着色器与数学公式没有公开。下面的内容按这个边界展开：第 1 节整理 Apple 的公开描述；第 2 节用几何光学的一阶近似推导背景为什么会被弯折，以及厚度变化怎样变成屏幕上的坐标位移；第 3、4 节按 Kyant0/AndroidLiquidGlass（现名 Backdrop）2.0.2 的源码，逐项对到圆角矩形 SDF、边缘法线、位移剖面、七点色散、Compose 图层与 Android 图形 API；第 5 节给出用法、参数、性能限制以及与 iOS 的差异。Kyant 的库是 Apache 2.0 许可的第三方实现，不是 Apple 的代码，也不代表 iOS 的内部做法。

## 1. Apple 公开的 Liquid Glass 结构

### 1.1 功能层、材质变体与公开 API

Apple 的 [Human Interface Guidelines](https://developer.apple.com/design/human-interface-guidelines/materials) 把 Liquid Glass 定义为一种动态材质，用来构成控件与导航所在的独立功能层。功能层浮在内容层上方，内容可以滚动到玻璃下方并从背后透出；HIG 要求不要把 Liquid Glass 用在内容层，也建议只在最重要的功能元素上使用。WWDC25 的 [Meet Liquid Glass](https://developer.apple.com/videos/play/wwdc2025/219/) 进一步给出使用边界：不要叠加玻璃，顶层元素改用填充、透明度或 vibrancy 来融进材质。

系统提供两种变体，HIG 规定二者不要混用。

表：Apple 公开的两种 Liquid Glass 变体

| 变体 | 行为 | 适用条件 |
|---|---|---|
| Regular | 模糊并调整背景亮度，自动适配明暗；系统组件默认使用 | 任何尺寸、任何内容；文字较多的面板、侧栏与弹窗 |
| Clear | 持续高透明，不提供同等自适应；需要时加深色暗化层 | 照片、视频等媒体背景；明亮背景可考虑 35% 暗化层；前景内容应粗大明亮 |

SwiftUI 用 [`glassEffect(_:in:)`](https://developer.apple.com/documentation/swiftui/view/glasseffect(_:in:)) 给视图加材质，默认变体是 `.regular`、默认形状是 `Capsule`；`.regular.tint(.orange).interactive()` 可以给自定义控件加色调和触摸反馈。多个玻璃视图放进 [`GlassEffectContainer`](https://developer.apple.com/documentation/swiftui/glasseffectcontainer) 后，SwiftUI 会把这些形状交给容器一起渲染，提升性能，并按容器间距让形状相互融合、在转场时变形；`glassEffectID`、`glassEffectUnion` 负责标识与合并形状。UIKit 对应 [`UIGlassEffect`](https://developer.apple.com/documentation/uikit/uiglasseffect)，可设置样式、`isInteractive` 与 `tintColor`；AppKit 对应 `NSGlassEffectView`。这些接口只控制形状、变体、色调、交互和组合方式，玻璃内部怎样采样、模糊、折射与打光由系统完成。

### 1.2 公开描述中的光学行为

WWDC25 把 Liquid Glass 称为一种 digital meta-material（数字超材料），并把 lensing（透镜效应）列为首要的视觉识别手段。Apple 的说法是，过去的材质主要散射光，Liquid Glass 会实时弯折、塑形并汇聚光；物体出现和消失时，材质会逐步改变光线的弯折程度，形成保留光学连续性的过渡，并非简单淡入淡出。WWDC 的演示只呈现了背景在边缘附近被拉折和汇聚的效果，没有给出公式。

同一场演讲还列出了材质里共同起作用的几层行为。高光按几何形状受光，设备移动或解锁时高光沿边缘移动；阴影随背景内容改变，内容越复杂阴影越明显，尺寸变大时材质模拟得更厚，阴影更深、透镜与折射更强、散射更柔；色调与动态范围随背景变化，小元素可以整体切换明暗，大元素则不翻转；交互时材质从手指下方被点亮，光扩散到相邻玻璃；滚动边缘效果与 Liquid Glass 配合，让内容渐隐到玻璃下方。这些行为说明 iOS 的 Liquid Glass 是一组图层与参数的合成，单独的模糊或透明度无法覆盖。

2026 年 6 月的 WWDC26 与 9 月的系统更新又调整了 Liquid Glass。Apple 在 [Platforms State of the Union](https://developer.apple.com/videos/play/wwdc2026/102/) 中说，27 版本让 Liquid Glass 更有效地扩散背后的复杂内容，并加入暗色边缘和更亮的高光来增强层次；设置里新增滑块，可在“极致通透”到“完全着色”之间调节。已经采用 Liquid Glass 的应用在 iOS 27 上无需重新编译即可获得这些改进。渲染参数由系统统一管理，应用只提交形状和角色，视觉结果可以随系统版本变化。

![Apple 公开的 Liquid Glass 结构](/images/android-liquid-glass/01-ios-layers.webp)

图 1：Apple 公开的 Liquid Glass 结构。功能层与内容层分离，lensing、高光、阴影和自适应由系统共同完成；底部的 Regular、Clear 与 iOS 27 调整来自 Apple 的公开资料。

### 1.3 未公开的部分与本文口径

公开资料没有说明 iOS 用什么光线模型、采样多少次、怎样计算高光与阴影，也没有公开着色器源码。设计文档和 WWDC 讲的是材质行为与用法，SwiftUI 与 UIKit 只暴露形状、色调、交互等有限控制项。可以写出的只是与观察结果一致的光学抽象，无法写出可以逐行核对的“官方公式”。

因此需要区分两种口径。第 2 节的公式是物理光学的一阶近似，用来解释厚度梯度、偏折和色散之间的关系；第 3、4 节是 Backdrop 2.0.2 的真实代码与真实公式，可以逐行对照。Backdrop 2.0.2 发布于 2026 年 12 月 2 日，main 分支在 2026 年 12 月 12 日的提交是 [`28df770`](https://github.com/Kyant0/AndroidLiquidGlass/commit/28df770f7a7b4e5aec58b3a27e4e242c72739625)；公开源码里没有对接 iOS 27 设置滑块或自动扩散、自动暗边的代码，扩散、暗边和着色由调用者用 `blur`、`innerShadow`、`onDrawSurface` 等参数拼出来。

## 2. 光学模型：从折射到屏幕采样位移

### 2.1 折射定律与平行平板

光从空气进入玻璃时，传播方向与界面法线的夹角发生变化，满足 Snell 定律。用矢量写，设入射光单位方向为 `i`（指向界面），`N` 为指向入射介质的单位法线，`η = n₁ / n₂` 为两侧折射率之比，透射方向 `t` 为：

```text
n₁ sin θ₁ = n₂ sin θ₂

t = η i + (η cos θᵢ − cos θ_t) N
η = n₁ / n₂,   cos θᵢ = −N · i,   cos θ_t = √(1 − η² (1 − cos² θᵢ))
```

玻璃的折射率约为 1.5，空气接近 1。光从空气进入玻璃时向法线靠拢，从玻璃回到空气时远离法线。厚度均匀、两表面平行的平板会让两次偏折互相抵消，出射光与入射光平行，只多出一段侧向平移。均匀平板不会让不同位置的光发生不同的偏转，因此不会产生透镜式的背景弯曲。把平板换成楔形、球面或边缘有倒角的玻璃，厚度开始随位置变化，出射光的方向也随之随位置变化。

### 2.2 厚度场产生的光程差

把玻璃看成一块厚度为 `T(x, y)` 的薄透明板，折射率 `n` 为常数，周围是空气。沿近似垂直于屏幕的方向穿过这块板，光在玻璃里比在空气里多走的光程是 `(n − 1)T(x, y)`，对应的相位延迟为：

```text
φ(x, y) = k (n − 1) T(x, y),   k = 2π / λ
```

相位随横向位置变化，波前就会倾斜。近轴近似下，出射光的横向偏折角等于相位梯度除以波数：

```text
θ(x, y) ≈ (1 / k) ∇φ(x, y) = (n − 1) ∇T(x, y)
```

`∇T` 指向厚度增大的方向，光因此向更厚的一侧偏折。这是薄相位板模型的常用近似。真实的玻璃有两个折射面，表面法线随位置转动，严格计算要在每个面上使用 Snell 定律并沿光线追迹；一阶近似把两次作用合并进一个厚度场，在平板、小角度和缓变表面的条件下有效。

### 2.3 近轴近似下的采样映射

把玻璃放在背景与观察者之间。设显示像素为 `p = (x, y)`，从该像素对应的背景点发出的光穿过玻璃后偏折了 `θ(p)`，到达观察面时横向移动了约 `L θ(p)`，其中 `L` 是玻璃到观察面的等效距离。于是像素 `p` 处看到的颜色，应当从背景坐标 `u(p)` 处采样：

```text
u(p) ≈ p − L θ(p) = p − L (n − 1) ∇T(p)
```

位移方向与 `∇T` 相反，采样点落在较薄的一侧。`∇T` 越大，采样点离 `p` 越远；`∇T = 0` 的平坦区域没有位移，直接透传。`T` 的二阶导数决定映射的局部放大率：正负号与大小不同，背景会被拉伸、压缩，或者在强梯度下折叠。屏幕空间的做法不需要真的发射光线，只要对每个像素算出 `u(p)`，再在背景图上取值。玻璃的模糊、着色和高光分别作为额外的图层叠加。

![厚度变化怎样转化为采样位移](/images/android-liquid-glass/02-optics.webp)

图 2：厚度变化怎样转化为采样位移。上方示意平行平板与厚度渐变平板的出射方向，下方给出折射、相位与采样公式；图中的角度和位移已放大。

### 2.4 色散与真实玻璃

玻璃的折射率随波长变化，可见光范围内常用 [Cauchy 公式](https://en.wikipedia.org/wiki/Cauchy%27s_equation)近似：

```text
n(λ) = A + B / λ²
```

蓝紫光的折射率略大于红光，因此不同波长的采样位移不同：

```text
u(p, λ) ≈ p − L (n(λ) − 1) ∇T(p)
```

同一像素的红、绿、蓝分量取自略微错开的背景位置，在边缘形成彩色条带，这就是色散。真实玻璃的色散强弱由材料决定，火石玻璃比冕牌玻璃明显；在界面里，逐波长采样意味着每次像素查询要做多次背景读取，代价很高。多数屏幕效果改用少量固定偏移的采样来模拟色边，不按真实光谱计算。Apple 没有公开它是否或怎样处理色散，Backdrop 则提供了可选的七点色散，细节在 3.5 节。

## 3. AndroidLiquidGlass 的位移场

AndroidLiquidGlass 最初是面向 Jetpack Compose 的 Android 库，仓库名沿用至今。[1.0.6](https://github.com/Kyant0/AndroidLiquidGlass/tree/1.0.6)（2026-02-14）仍是纯 Android 实现；[2.0.0](https://github.com/Kyant0/AndroidLiquidGlass/releases/tag/2.0.0)（2026-05-28）改为 Compose Multiplatform，README 标题改成 Liquid Glass (Backdrop)，Maven 坐标为 `io.github.kyant0:backdrop`。截至 2026 年 12 月，Maven Central 上最新版本是 [2.0.2](https://central.sonatype.com/artifact/io.github.kyant0/backdrop)（2026-12-02），main 分支在 2026-12-12 的提交是 [`28df770`](https://github.com/Kyant0/AndroidLiquidGlass/commit/28df770f7a7b4e5aec58b3a27e4e242c72739625)。Android 侧 `minSdk = 21`，真正的效果受 `RenderEffect`（API 31）与 `RuntimeShader`（API 33）限制。

### 3.1 项目版本与代码结构

库只提供底层的修饰符与效果，不提供现成的高级控件。仓库里的 `LiquidButton`、`LiquidToggle`、`LiquidSlider`、`LiquidBottomTabs` 都在示例应用 `app/` 中，展示怎样组合这些效果。`backdrop` 模块的核心是 `Backdrop` 接口：它只要求在给定的 `DrawScope` 里把背景画出来。`Modifier.drawBackdrop(...)` 把这份背景按玻璃的坐标重画进离屏层，在离屏层上挂 `RenderEffect` 链，再用玻璃形状裁剪并叠加表面、内容和高光。

表：Backdrop 2.0.2 中与透镜相关的源码

| 文件（相对 `backdrop/src/commonMain/kotlin/com/kyant/backdrop/`） | 作用 |
|---|---|
| `effects/Lens.kt` | `lens` 公开函数：取圆角半径、设置 uniform、维护 padding，只接受圆角类形状 |
| `internal/Shaders.kt` | 圆角矩形 SDF、普通折射、七点色散、Default 与 Ambient 高光着色器 |
| `DrawBackdropModifier.kt` | `drawBackdrop`、`drawPlainBackdrop` 节点；离屏图层、效果链、叠放顺序与导出背景 |
| `backdrops/LayerBackdrop.kt`、`backdrops/LayerBackdropModifier.kt` | 把内容记录成背景并处理坐标换算 |
| `effects/Blur.kt`、`effects/ColorFilter.kt` | 模糊、颜色矩阵、`vibrancy()` 饱和度调整 |
| `highlight/`、`shadow/` | 高光、外阴影、内阴影的节点与默认参数 |

### 3.2 圆角矩形 SDF

透镜效果先计算像素到圆角矩形边界的距离。设元素尺寸为 `S = (Sx, Sy)`，半尺寸 `b = (bx, by) = S / 2`，局部像素 `p`，以元素中心为原点的坐标 `c = p − b`。按 `c` 所在象限，从 `R = (R_tl, R_tr, R_br, R_bl)` 取圆角半径 `r`，左上、右上、右下、左下各用各的半径。圆角矩形的有符号距离场为：

```text
v = |c| − (b − r·1)
sd(c) = ‖max(v, 0)‖₂ + min(max(vx, vy), 0) − r
s = −sd(c)
```

这是 [Inigo Quilez 的二维圆角盒 SDF](https://iquilezles.org/articles/distfunctions2d/)：`sd` 在形状外部为正，在边界上为 0，在内部为负；对形状内部的像素，`s = −sd(c)` 就是到边界的距离。`v` 的几何含义是：把坐标的绝对值减去半尺寸，再补回圆角半径。`v` 的两个分量都为负时，像素处在直边区域内；两个分量都为正时，像素位于某个圆角圆心的外侧，`max(v, 0)` 的模长是到该圆心的距离；只有一个分量为正时，模长退化为到相应直边的距离。三种情况合并起来，`sd(c)` 就是到圆角矩形边界的有符号距离。

### 3.3 边缘法线

采样方向从边界的法线得到。着色器计算梯度时换用稍大的圆角半径 `r_g`，没有直接对距离判定用的 `sd` 求导：

```text
r_g = min(1.5 r, min(bx, by))
v_g = |c| − (b − r_g·1)

g(c) = sign(c) ⊙ normalize(max(v_g, 0))            v_g,x ≥ 0 或 v_g,y ≥ 0
g(c) = sign(c) ⊙ (1, 0) 或 sign(c) ⊙ (0, 1)         v_g,x < 0 且 v_g,y < 0，取 v_g 较大的一轴

m(c) = normalize(g(c) + β · c / ‖c‖)
```

第一行是圆角圆弧外侧的法线，第二行是直边区域的法线；`sign(c)` 按像素所在象限翻转方向，所以 `g(c)` 总体指向形状外侧。法线使用的圆角半径是 `r_g`，距离判定使用的仍是 `r`。`r_g` 最大取到元素短边的一半，因此胶囊形和很扁的圆角矩形也不会算出超出范围的法线。`β` 是着色器里的 `depthEffect` 开关：为 1 时把由中心指向像素的径向单位向量 `c / ‖c‖` 叠加到 `g(c)` 上再归一化，改变圆角处的采样方向；为 0 时只保留 SDF 法线。

![圆角矩形的 SDF 与边缘法线](/images/android-liquid-glass/03-sdf-rim.webp)

图 3：圆角矩形的 SDF 与边缘法线。带状区域宽 H，边界处采样位移最大，向内按剖面衰减；右侧给出距离、法线和 depthEffect 的公式。

### 3.4 位移函数与折叠

下面是普通折射着色器的核心部分，省略了 uniform 声明与两个辅助函数：

```glsl
float d = circleMap(1.0 - -sd / refractionHeight) * refractionAmount;
float gradRadius = min(radius * 1.5, min(halfSize.x, halfSize.y));
float2 grad = normalize(gradSdRoundedRect(centeredCoord, halfSize, gradRadius)
                        + depthEffect * normalize(centeredCoord));
float2 refractedCoord = coord + d * grad;
return content.eval(refractedCoord);
```

`content.eval(coord)` 读取输入图像在 `coord` 处的颜色；它在普通路径里只被调用一次。`Lens.kt` 传给 shader 的 `refractionAmount` 是调用者给定值的相反数，所以下面用调用者可见的正数表示：`refractionAmount = −A`，`refractionHeight = H`。`circleMap(x) = 1 − √(1 − x²)`。令 `t = s / H`，在 `t < 1` 的带状区域内：

```text
f(t) = circleMap(1 − t) = 1 − √(1 − (1 − t)²) = 1 − √(2t − t²)
d = −A f(t)
u(p) = p + d m(c) = p − A f(t) m(c)
```

`s ≥ H` 的内部区域不做位移，直接返回 `content.eval(coord)`；形状外部的像素在裁剪阶段被去掉，不参与最终画面。在边界上 `s = 0`，`f(0) = 1`，像素向内采样 `A` 像素；`t = 0.25` 时 `f ≈ 0.339`，`t = 0.5` 时 `f ≈ 0.134`，`t = 0.75` 时 `f ≈ 0.032`，到 `t = 1` 回到 0。曲线的斜率在边界附近很大，位移几乎全部集中在紧贴边界的薄层里，这决定了透镜感主要出现在轮廓附近。

把直边局部拉平，设某像素离边界的向内距离为 `s`。它采样到的背景点在同一条内法线上，离边界的距离为 `s_u(s) = s + A f(s / H)`。对 `s` 求导：

```text
ds_u / ds = 1 + (A / H) f'(t)
          = 1 − (A / H) · (1 − t) / √(2t − t²)
```

记 `k = A / H`。导数小于 0 的范围是 `t < 1 − 1 / √(1 + k²)`。`k = 2` 时阈值为 `1 − 1 / √5 ≈ 0.553`：在靠近边界的约 55% 带宽内，显示位置向内移动时，采样到的背景位置反而在变浅，映射发生折叠。边界像素看到的是约 `2H` 深度处的背景，往内走一小段后，采样深度退到约 `0.76H`，再重新向 `H` 增加。映射不单调，背景纹理就会在边缘被压缩并翻转。`k` 越大，折叠区越宽；`k` 越小时，导数只在紧贴边界的很薄一层内为负，其余边带表现为单调压缩。

![边缘带的位移剖面与采样折叠](/images/android-liquid-glass/04-profile.webp)

图 4：边缘带的位移剖面与采样折叠。左图是权重 `f(t)`，右图是 `k = A / H = 2` 时显示位置与采样深度的一维映射；黄色区域为导数小于 0 的折叠区。

### 3.5 色散采样

开启 `chromaticAberration` 后，`Lens.kt` 换用 `RoundedRectRefractionWithDispersionShaderString`，并把 `chromaticAberration` uniform 设为 1。新增的色散强度由中心化坐标的乘积决定：

```text
δ = (c_x · c_y) / (b_x · b_y)
Δ = d · m · δ = −A f(t) δ m
```

`δ` 的取值范围是 [−1, 1]，在包围盒的四个角方向达到极值；圆角矩形的边界落在包围盒四角的内侧，所以边界上的最大 `|δ|` 略小于 1，圆角越小越接近 1。像素落在水平中线（`c_y = 0`）或垂直中线（`c_x = 0`）时 `δ = 0`；四个圆角附近 `|δ|` 最大；象限翻转时 `δ` 变号，偏移方向随之反转。接着着色器以绿色采样点 `u_0` 为基准，沿 `Δ` 取 7 个位置：

```text
u_κ = u_0 + κ Δ,   κ ∈ { 1, 2/3, 1/3, 0, −1/3, −2/3, −1 }
```

七个位置依次叫红、橙、黄、绿、青、蓝、紫。每个位置都返回完整的 RGBA，但最终颜色按通道拆开、乘固定权重再相加：

```text
R = (R_red + R_orange + R_yellow) / 3.5 + R_purple / 7
G = G_orange / 7 + (G_yellow + G_green + G_cyan) / 3.5
B = (B_cyan + B_blue + B_purple) / 3
A = (A_red + A_orange + A_yellow + A_green + A_cyan + A_blue + A_purple) / 7
```

每行权重之和都是 1：`R` 是 `3 / 3.5 + 1 / 7 = 1`，`G` 是 `1 / 7 + 3 / 3.5 = 1`，`B` 是 `3 / 3 = 1`，`A` 是 `7 / 7 = 1`。白色输入经过这套权重仍然输出白色，非白色输入会在边缘出现方向随象限翻转的彩色条带。`δ = 0` 时七个采样点重合，色散自动退化为原色。这里没有 `n(λ)`，没有真实波长对应的折射率，采样点和权重都是写死的；[Shaders.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/internal/Shaders.kt) 中的 `chromaticAberration` uniform 只控制这项叠加是否生效。

![色散：七个采样点的加权组合](/images/android-liquid-glass/05-dispersion.webp)

图 5：色散由七个等距采样点和固定的通道权重组成；中线处 `δ = 0`，四角方向 `|δ|` 最大，权重矩阵每行之和为 1。

### 3.6 参数范围与形状约束

`lens(refractionHeight, refractionAmount, depthEffect, chromaticAberration)` 的 `refractionHeight` 和 `refractionAmount` 都以像素计，调用时用 `dp.toPx()` 换算；任何一个不大于 0 时函数直接返回，不添加效果。Kyant 的文档给出口径：`refractionHeight` 不超过最小圆角半径，`refractionAmount` 不超过元素的最小边长。`H` 超过圆角半径后，带状区域越过圆角可以覆盖的范围，相邻边的法线区域在内部相遇，采样方向在交界处跳变，画面会出现不连续。`A` 只决定位移幅度，没有硬性的几何上限，但过大的 `A` 会加深 3.4 节所说的折叠。

`lens` 只支持圆角类形状：Compose 的 `CornerBasedShape`、`AbsoluteRoundedCornerShape`，以及 Kyant Shapes 的 `RoundedRectangularShape`；取不到圆角半径时抛出 `UnsupportedOperationException`。图形 API 低于 33 时，`lens` 在入口处直接返回，原因在 4.5 节说明。

## 4. Compose 渲染管线

把上面的公式放到 Android 上，需要解决图层从哪里来、画在哪个坐标系、效果链按什么顺序执行、形状怎样裁剪、多个玻璃怎样叠放。Backdrop 用 Compose 的 `GraphicsLayer`、Modifier 节点，以及 Android 的 `RenderEffect`、`RuntimeShader` 完成这些工作。

### 4.1 背景图层与坐标

背景通过 `Backdrop` 接口提供。最常见的实现是 `LayerBackdrop`：用 `rememberLayerBackdrop()` 创建，再给内容加上 `Modifier.layerBackdrop(backdrop)`；内容每次绘制时，`LayerBackdropNode` 在画完内容后把 `backdrop.onDraw` 记录进内部的 `GraphicsLayer`。`rememberLayerBackdrop { drawRect(Color.White); drawContent() }` 可以先画一层不透明底色，再把内容叠上去，避免背景在内容之外出现透明像素。

玻璃绘制时，[`LayerBackdrop.drawBackdrop`](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/backdrops/LayerBackdrop.kt) 先找背景层与玻璃节点的位置差：用 `layerCoordinates.localPositionOf(coordinates)` 得到玻璃相对于记录层的偏移，再把记录层平移 `−offset` 后画进玻璃的离屏层。玻璃自身如果带 `layerBlock` 缩放或旋转，这个变换只应作用于玻璃的外观，不应让里面的背景跟着缩放。`LayerBackdrop` 为此创建 `InverseLayerScope`，按 `layerBlock` 的缩放与旋转算出线性部分的逆矩阵，在画背景前先应用逆变换，使背景保持原尺寸与方向。`drawBackdrop` 的 `layerBlock` 因此和普通的 `Modifier.graphicsLayer` 有区别：放进 `layerBlock` 的缩放会被库在取背景时抵消，背景仍然对齐屏幕；放在修饰符链前面的 `graphicsLayer` 会把整个玻璃连同背景一起缩放。

`CanvasBackdrop` 直接执行自定义 `DrawScope`，不依赖坐标；`CombinedBackdrop` 依次绘制多个背景；`rememberBackdrop` 给已有背景包一层前后绘制；`emptyBackdrop` 不画任何内容。玻璃叠玻璃时要用的 `exportedBackdrop` 在 4.3 节说明。

### 4.2 离屏层、padding 与效果链

`Modifier.drawBackdrop` 由几个 Modifier 节点组成：可选的内阴影、外阴影、高光，以及核心的 `DrawBackdropNode`。核心节点做三件事：测量元素并让内容层按 shape 裁剪；维护一个离屏 `GraphicsLayer`，把背景重新画进去；把 `BackdropEffectScope` 配置出的 `RenderEffect` 挂到该离屏层上。

背景经过模糊、透镜这类会读取邻域的滤镜时，采样范围可能超出元素边界。库用 `padding` 表示离屏层相对元素额外扩出的像素：图层尺寸是元素尺寸加 `2 × padding`，背景绘制前先把画布平移 `(padding, padding)`，绘制完再移回；着色器收到的 `offset` uniform 是 `(−padding, −padding)`，这样 `coord + offset` 就把图层坐标换回了元素局部坐标，`centeredCoord` 才能和 `size` 对齐。`Blur.kt` 在边缘处理策略不是 `TileMode.Clamp`，或链上已有前序效果时，把 `padding` 提高到模糊半径；`Lens.kt` 则在入口处把 `padding` 减去 `refractionHeight`（下限为 0）。透镜采样朝形状内部，不需要为它保留形状外的边距；模糊阶段建立了 padding 时，透镜阶段会从里面减去 H。

效果通过 `BackdropEffectScope` 的扩展函数加入。`vibrancy()` 把饱和度乘以 1.5，本质是一个 4×5 颜色矩阵，亮度权重为 0.213、0.715、0.072；`colorControls` 在它之上支持 brightness、contrast、saturation；`opacity()` 只缩放 alpha。颜色调整走 `ColorFilterEffect`，模糊走 `BlurEffect`，透镜走 `RuntimeShaderEffect`，其输入 shader 名为 `content`，对应 AGSL 里的 `uniform shader content`。每调用一次 `effect(...)`，新效果都被包到已有 `RenderEffect` 的外层，Android 侧对应 `RenderEffect.createChainEffect(outer, inner)`。

文档要求按 `colorFilter → blur → lens` 的顺序调用，也就是最终链为 `lens(blur(colorFilter(input)))`。这个顺序与作用一致：先调整背景的颜色与饱和度，再做空间模糊，随后在已经平滑的背景上做坐标重映射。若把色控放在透镜之后，颜色就按透镜后的结果调整；若把模糊放在透镜之后，被压缩的纹理又会重新糊掉。`onDrawSurface` 在效果链之后执行，用来画白色或带色调的表面层，不属于 `RenderEffect`。

![一次 drawBackdrop 的执行顺序](/images/android-liquid-glass/06-pipeline.webp)

图 6：一次 drawBackdrop 的执行顺序。背景先记录到 GraphicsLayer，再进入带 padding 的离屏层；效果链按色控、模糊、透镜的顺序组合，之后叠加表面、内容、高光与阴影；底部标出不同 API 级别的降级结果。

### 4.3 背景组合与玻璃叠玻璃

Backdrop 的几种实现覆盖不同的背景来源。`LayerBackdrop` 依赖坐标，适合页面上不断滚动的内容；`CanvasBackdrop` 与坐标无关，适合纯色、固定图案或测试；`CombinedBackdrop` 把两个、三个或任意多个背景按顺序绘制到同一块离屏层里，滑块示例把页面背景与轨道背景组合，让拇指同时折射两者；`rememberBackdrop` 在已有背景前后插入自定义绘制；`emptyBackdrop` 不画任何内容。

玻璃面板上再放玻璃按钮时，内层玻璃应折射“外层玻璃已经合成好的结果”，不应重新折射页面背景。直接给包含 `drawBackdrop` 的容器加 `layerBackdrop` 并让内层引用它会形成循环：容器被记录成背景时，内部的玻璃又要读取这份背景，绘制递归进行，仓库的 [Glass Bottom Sheet 教程](https://kyant.gitbook.io/backdrop/tutorials/glass-bottom-sheet)记录过由此引发的 `RenderThread` SIGSEGV。`drawBackdrop` 的 `exportedBackdrop` 参数解决这个问题：外层节点另建一个 `LayerBackdrop`，把 `onDrawBehind`、透镜结果、`onDrawSurface` 与 `onDrawFront` 记录进去，跳过 `drawContent`；内层玻璃用这个背景就能看到面板与背景，看不到外层的前景文字和图标，也不会回指外层。

这些是图层级别与坐标级别的组合，不是形状级别的合并。两个玻璃胶囊靠近时不会像 Apple 的 `GlassEffectContainer` 那样自动融合成一个连续形状，也不会在转场时形变；相邻玻璃需要各自的 `drawBackdrop` 调用与坐标管理。

![背景来源、组合与玻璃叠玻璃](/images/android-liquid-glass/07-backdrops.webp)

图 7：Backdrop 的几种背景来源、坐标对齐与逆变换，以及用 exportedBackdrop 让内层玻璃折射外层面板的流程；红色区域是应避免的循环写法。

### 4.4 高光、阴影与表面层

高光复用了 3.3 节的 SDF 法线。着色器取 `g = gradSdRoundedRect(...)` 与光源方向 `L = (cos angle, sin angle)`，对每个片元计算点积。Default 样式的强度为 `|g·L|^falloff`，Ambient 样式为 `step(0, g·L) · |g·L|^falloff`。高光在这里被简化为一圈沿边缘分布的权重，不按视角和折射率计算 Fresnel 反射：直边上法线与 L 平行的部分变亮，圆角处按法线转动连续变化；Default 取绝对值，相对两侧都亮，Ambient 只保留点积为正的一侧。

[`HighlightModifier`](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/highlight/HighlightModifier.kt) 把描边画在独立图层里：Paint 的线宽取 `2 × highlight.width`（限制在短边一半以内），用 `BlurMaskFilter` 做模糊，默认以 `BlendMode.Plus` 叠加。描边先按形状轮廓裁剪，只留下轮廓内侧的一半；节点先调用 `drawContent()`，再把高光层画上去。Default 样式为白色、50% 透明度、线宽 0.5dp、模糊半径 0.25dp、`angle = 45°`、`falloff = 1`；Ambient 样式固定为 45° 与 falloff 1，颜色为白色，alpha 由 `intensity` 给出（默认 0.38）。`Highlight.Plain` 不带方向权重，只画一圈纯色描边。

外阴影与内阴影都借助离屏层和模糊轮廓。[`ShadowModifier`](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/shadow/ShadowModifier.kt) 先用带模糊的 Paint 画形状轮廓，再用平移后的轮廓以 `BlendMode.Clear` 挖掉重叠部分，再把阴影层画在内容之前；默认 radius 24dp、offset `(0, 4dp)`、黑色 10% alpha。[`InnerShadowModifier`](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/shadow/InnerShadowModifier.kt) 在内容之后执行，先按形状轮廓裁剪，再叠加带模糊的轮廓层并以偏移形状挖空；默认 radius 24dp、offset `(0, 24dp)`、黑色 15% alpha，并且只在 `isRenderEffectSupported()` 为真时生效。

`onDrawSurface` 可以画纯色、渐变或带色调的表面。[底部胶囊条教程](https://kyant.gitbook.io/backdrop/tutorials/glass-bottom-bar)用 `drawRect(Color.White.copy(alpha = 0.5f))` 提高可读性；做彩色玻璃时，先用 `BlendMode.Hue` 画目标色，再叠一层较高透明度的同色，让色调改变背景色相而保留明暗。`onDrawBehind` 在透镜结果之前执行，`onDrawFront` 在内容之后执行，`onDrawBackdrop` 可以包裹背景绘制本身。表面层可编程，库不替调用者判断可读性或自动切换明暗。

![高光与阴影的方向、权重和叠放顺序](/images/android-liquid-glass/08-highlight-shadow.webp)

图 8：高光按 SDF 法线与光方向的点积加权；阴影通过模糊轮廓与偏移 Clear 挖空生成；右侧列出从高光到外阴影的叠放顺序和源码默认参数。

### 4.5 Android 版本与图形栈

Backdrop 2.0.2 的 Android 实现直接使用平台图形接口：颜色调整对应 `RenderEffect.createColorFilterEffect`，模糊对应 `BlurEffect`，透镜对应 `RuntimeShader` 与 `RenderEffect.createRuntimeShaderEffect`，高光的方向权重同样由 AGSL 计算，但作为描边 Paint 的 shader 使用。着色器由 Android 的运行时着色器与硬件渲染管线编译后在 RenderThread 提交给 GPU。API 31（Android 12）引入 `RenderEffect`，API 33（Android 13）引入 `RuntimeShader`。库在公共代码里用 expect/actual 提供 `isRenderEffectSupported()` 与 `isRuntimeShaderSupported()`，Android 实现只检查 `Build.VERSION.SDK_INT`，没有按 GPU 型号或驱动能力做白名单。

表：Backdrop 2.0.2 在 Android 上的效果可用性（按源码中的版本判断）

| 系统版本 | API | 色控、饱和度与模糊 | 透镜与方向高光 | 七点色散 | 其他 |
|---|---|---|---|---|---|
| Android 5.0–11 | 21–30 | 不生效 | 不生效；高光退化为不带方向权重的模糊描边 | 不生效 | 背景、表面、内容与外阴影仍可绘制；内阴影跳过 |
| Android 12–12L | 31–32 | 生效 | 透镜跳过；高光着色器跳过，退化为模糊描边 | 不生效 | 内阴影可用 |
| Android 13 及以上 | 33+ | 生效 | 生效 | 可选开启 | 完整效果链 |

表里的“可用”只表示代码路径会进入，不代表所有设备上的画面与耗时一致。着色器能否被驱动正确编译、模糊半径多大、同时存在多少块玻璃，都会影响帧耗时。仓库没有给出性能数据，本文也没有在真机上做基准测试，所以这里只描述开销来源，不给出毫秒数字。

2.0.0 起同一个库还面向 Compose Multiplatform 的 desktop、iOS 与 Web 目标；这些平台走 Skia 的 `RuntimeEffect.makeForShader` 与 `ImageFilter.makeRuntimeShader`，与 Android 路径共用同一份着色器字符串，平台差异封装在 expect/actual 的运行时着色器与效果实现里。本文只讨论 Android 路径。

## 5. 用法、参数与适用范围

### 5.1 最小示例

在 Gradle 中加入 Backdrop 依赖：

```kotlin
// build.gradle.kts
dependencies {
    implementation("io.github.kyant0:backdrop:2.0.2")
}
```

下面的代码把页面内容记录成背景，并在屏幕底部叠一条带透镜、模糊和白色表面的玻璃条。`PageContent` 是占位的内容 Composable。

```kotlin
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import com.kyant.backdrop.backdrops.LayerBackdrop
import com.kyant.backdrop.backdrops.layerBackdrop
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import com.kyant.backdrop.drawBackdrop
import com.kyant.backdrop.effects.blur
import com.kyant.backdrop.effects.lens
import com.kyant.backdrop.effects.vibrancy

@Composable
fun GlassBottomBar(
    backdrop: LayerBackdrop,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier
            .fillMaxWidth()
            .height(64.dp)
            .drawBackdrop(
                backdrop = backdrop,
                shape = { RoundedCornerShape(32.dp) },
                effects = {
                    vibrancy()
                    blur(4.dp.toPx())
                    lens(
                        refractionHeight = 16.dp.toPx(),
                        refractionAmount = 32.dp.toPx(),
                    )
                },
                onDrawSurface = { drawRect(Color.White.copy(alpha = 0.5f)) },
            ),
    )
}

@Composable
fun DemoScreen() {
    val backdrop = rememberLayerBackdrop {
        drawRect(Color.White)
        drawContent()
    }
    Box(Modifier.fillMaxSize()) {
        PageContent(
            Modifier
                .matchParentSize()
                .layerBackdrop(backdrop)
        )
        GlassBottomBar(
            backdrop = backdrop,
            modifier = Modifier.align(Alignment.BottomCenter),
        )
    }
}
```

`effects` 里的顺序是 `vibrancy()`、`blur()`、`lens()`，与 4.2 节的要求一致。尺寸或效果块读取的状态变化时，库会重新执行效果块并更新 uniform，着色器实例从缓存中取出。`onDrawSurface` 画 50% 白色表面，主要用于提高文字和图标在复杂背景上的可读性。`drawBackdrop` 的 `highlight` 与 `shadow` 默认不为空，不需要时显式传 `highlight = null` 或 `shadow = null`。

### 5.2 参数选择

仓库的教程与示例组件给出了几组可运行的参数。

表：仓库示例中的几组透镜参数

| 使用场景 | 模糊 | 折射高度 H | 折射量 A | 其他设置 |
|---|---|---|---|---|
| 底部胶囊条（教程） | 4 dp | 16 dp | 32 dp | `vibrancy()`；50% 白色表面 |
| 底部导航（`LiquidBottomTabs`） | 8 dp | 24 dp | 24 dp | `vibrancy()`；按压缩放 16 dp，表面色随主题 |
| 按钮（`LiquidButton`） | 2 dp | 12 dp | 24 dp | `vibrancy()`；按压位移与缩放，tint 可选 |
| 底部面板（教程） | 4 dp | 24 dp | 48 dp | `depthEffect = true`；50% 白色表面 |
| 滑块拇指（教程） | 无 | 12 dp | 16 dp | `chromaticAberration = true` |

这些数值是示例起点，不是 Apple 公布的 iOS 参数，也不保证在所有尺寸上都是最佳值。调参时先确定 H：H 控制边带宽度，示例里 H 取到了最小圆角半径的一半到四分之三（胶囊半径 32dp 配 H=16dp，底部面板半径 44dp 配 H=24dp，滑块拇指短边半径 16dp 配 H=12dp）。H 不能超过最小圆角半径，否则在圆角处会出现 3.6 节的不连续；圆角很小（例如 8dp）的矩形要增强透镜感时，优先换用圆角足够的形状，不要只把 H 往上调。

![五个阶段的效果对比](/images/android-liquid-glass/09-effect-stages.webp)

图 9：五个阶段的效果对比。按 Shaders.kt 的公式在 CPU 上复算，示例参数为 H = 20 px、A = 34 px、模糊 6 px；从原始背景到表面、内容与高光，展示各层怎样叠加。该图是离线模拟，不是真机截图。

A 与 H 的比值决定折叠区和视觉强度。示例中 A/H 落在 1 到 2 之间，边界附近能看到背景被拉折，但主体区域仍然清楚；A/H 增大时折叠区变宽，边缘纹理会压得更扁、翻得更明显。A 不能超过元素的最小边长。模糊半径越高，背景细节越少，透镜造成的形变更难看清，示例的模糊控制在 2 到 8 dp。表面层的白色 alpha 为 0.5 时文字可读性明显改善，但也会遮住一部分折射；可读性与透明感的取舍需要在真实内容上直接检查。做彩色玻璃时，[底部胶囊条教程](https://kyant.gitbook.io/backdrop/tutorials/glass-bottom-bar)先用 `BlendMode.Hue` 画目标色，再叠一层 75% 透明度的同色，让背景的明暗保留、色相向目标色靠拢。

### 5.3 交互与动态变化

Backdrop 没有内置手势、弹性动画或设备传感器输入，这些都由示例组件自己实现。`LiquidButton` 用按压进度驱动 `layerBlock` 的缩放、位移与拉伸，并叠加 `InteractiveHighlight` 在触摸位置绘制的白色光斑；`LiquidToggle` 与 `LiquidBottomTabs` 用 `DampedDragAnimation` 处理拖动与回弹。它们都在仓库的 `app/` 模块里，不属于 `backdrop` 模块的公共 API。

需要在缩放时保持背景不动，就把 scale 与 rotation 放进 `drawBackdrop` 的 `layerBlock`，不要在修饰符链更前面加同样的 `graphicsLayer`。Apple 所说的“尺寸变大时材质变厚”，在 Backdrop 里对应由调用者随尺寸或交互进度调整 H、A、模糊与阴影，库不会自动推算；设备运动驱动高光、自动明暗翻转、滚动边缘效果同样没有内置实现。两层面板需要叠玻璃时，按 4.3 节用 `exportedBackdrop` 建中间背景；多个来源需要一起被折射时，用 `rememberCombinedBackdrop` 组合。

### 5.4 性能与降级

Backdrop 的开销集中在四类操作：用 `GraphicsLayer` 每帧记录背景；为每个玻璃元素维护离屏层并重画背景；执行 `RenderEffect` 链（颜色矩阵、高斯模糊、运行时着色器）；在形状裁剪内叠加表面、内容、高光与阴影。透镜只在宽 H 的边带内改写坐标，但着色器仍对玻璃区域内的每个像素执行一次 `content.eval`；色散让边带内每次像素求值再增加 7 次纹理采样。玻璃元素越多、面积越大、模糊半径越大、开启色散的元素越多，GPU 与 RenderThread 的压力越高。

本文没有在真机上测量 Backdrop 的帧耗时或内存占用，也不给出具体性能数字。可控制的策略有：只在功能层的少数关键控件上使用材质；避免整屏或大面积动态玻璃；多个一起移动的控件共用同一个 `Backdrop`；优先使用不带色散的透镜；对低端设备准备降级方案。

降级可以按 4.5 节的表实现：API 31 以下把效果链当作不可用，只保留背景、表面、内容与外阴影；API 31 与 32 保留色控和模糊，不显示透镜；API 33 以上再启用透镜与可选色散。库只检查系统版本，没有 GPU 白名单，画面和耗时要在目标机型上验证。

可读性方面，Apple 的 HIG 要求在降低透明度、增强对比度、减弱动态效果等辅助功能设置下检查界面，并提醒不要在内容层使用 Liquid Glass。Backdrop 不读取这些系统设置，也不自动改变效果强度；应用如果面向普通用户，应提供关闭或简化玻璃效果的分支，并在玻璃下方保留足够不透明的表面色或暗化层。文字密集或需要严格对比度的界面，纯色表面比透明材质更可靠。

### 5.5 与 iOS 实现的差异

把 Apple 的公开行为与 Backdrop 2.0.2 放在一起，差异主要在以下方面。

表：Apple 公开行为与 Backdrop 2.0.2 的对照

| 项目 | Apple 公开的 Liquid Glass | Backdrop 2.0.2 |
|---|---|---|
| 光学模型 | 系统级 lensing，实时弯折、塑形与汇聚光线；实现未公开 | 圆角 SDF 边带、`circleMap` 位移与逐像素背景采样；二维近似，H 与 A 由调用者给定 |
| 厚度与尺寸 | 尺寸变大时模拟更厚材质，阴影、透镜与散射随之增强 | 不自动变化；由调用者在尺寸或交互动画里调整 H、A、模糊与阴影 |
| 色散 | 公开资料未说明 | 可选七点色散，位置和权重固定，不按波长计算 |
| 高光与光源 | 高光随几何、设备运动与交互变化 | 方向性边缘描边；示例组件用触摸光斑模拟交互发光，不读取设备运动 |
| 阴影与自适应 | 阴影随背景内容调整；小控件自动切换明暗，强调色随背景变化 | 外阴影与内阴影参数由调用者设定；明暗、色调与表面色需要应用按背景决定 |
| 形状合并与动效 | `GlassEffectContainer` 统一渲染并融合、变形多个形状，提供匹配几何与 materialize 转场 | 每个玻璃独立绘制；`exportedBackdrop` 处理层级折射；没有形状融合系统 |
| 外观设置 | iOS 27 设置滑块从极致通透调到完全着色，系统更新自动生效 | 没有系统设置接入；参数与版本行为由应用决定 |
| 平台与版本 | iOS、iPadOS、macOS、tvOS、watchOS 的 26 版本起，iOS 27 有系统级调整 | Android 12 / 13 起分级可用；2.0.x 通过 Compose Multiplatform 扩展到其他平台 |

这些差异决定了选型。需要 Jetpack Compose 里可编程、可复现的液态玻璃观感，并且能接受 Android 13 以上才有的完整透镜，Backdrop 2.0.2 是直接可用的底层方案，官方教程与示例组件覆盖了底部栏、底部面板、滑块、开关与按钮。需要 Apple 那种由系统统一处理的形状融合、动态厚度、自动可读性与辅助功能适配，Backdrop 不能替代，只能作为自定义实现的起点；对应的状态管理、性能预算与降级路径要由应用承担。

## 参考资料

**Apple 官方资料**

- [Apple Newsroom：Apple introduces a delightful and elegant new software design](https://www.apple.com/newsroom/2025/06/apple-introduces-a-delightful-and-elegant-new-software-design/)（2025-06-09）。
- [WWDC25 Session 219：Meet Liquid Glass](https://developer.apple.com/videos/play/wwdc2025/219/)。
- [Human Interface Guidelines：Materials](https://developer.apple.com/design/human-interface-guidelines/materials)。
- [SwiftUI：glassEffect(_:in:)](https://developer.apple.com/documentation/swiftui/view/glasseffect(_:in:))、[Glass](https://developer.apple.com/documentation/swiftui/glass)、[GlassEffectContainer](https://developer.apple.com/documentation/swiftui/glasseffectcontainer)。
- [SwiftUI：Applying Liquid Glass to custom views](https://developer.apple.com/documentation/swiftui/applying-liquid-glass-to-custom-views)。
- [UIKit：UIGlassEffect](https://developer.apple.com/documentation/uikit/uiglasseffect)。
- [Technology Overviews：Liquid Glass](https://developer.apple.com/documentation/technologyoverviews/liquid-glass)。
- [WWDC26 Session 102：Platforms State of the Union](https://developer.apple.com/videos/play/wwdc2026/102/)。
- [Apple Newsroom：Major updates for Apple’s software platforms are now available](https://www.apple.com/newsroom/2026/09/major-updates-for-apples-software-platforms-are-now-available/)（2026-09）。

**AndroidLiquidGlass / Backdrop**

- [Kyant0/AndroidLiquidGlass 仓库](https://github.com/Kyant0/AndroidLiquidGlass)，main 分支提交 [`28df770`](https://github.com/Kyant0/AndroidLiquidGlass/commit/28df770f7a7b4e5aec58b3a27e4e242c72739625)。
- [Backdrop 2.0.2 发布标签](https://github.com/Kyant0/AndroidLiquidGlass/releases/tag/2.0.2)、[Maven Central 页面](https://central.sonatype.com/artifact/io.github.kyant0/backdrop)。
- [Backdrop 文档](https://kyant.gitbook.io/backdrop)、[Backdrops API](https://kyant.gitbook.io/backdrop/api/backdrops)、[Backdrop effects API](https://kyant.gitbook.io/backdrop/api/backdrop-effects)。
- 教程：[Glass Bottom Bar](https://kyant.gitbook.io/backdrop/tutorials/glass-bottom-bar)、[Glass Bottom Sheet](https://kyant.gitbook.io/backdrop/tutorials/glass-bottom-sheet)、[Glass Slider](https://kyant.gitbook.io/backdrop/tutorials/glass-slider)。
- 源码：[Shaders.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/internal/Shaders.kt)、[Lens.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/effects/Lens.kt)、[Blur.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/effects/Blur.kt)、[ColorFilter.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/effects/ColorFilter.kt)。
- 源码：[DrawBackdropModifier.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/DrawBackdropModifier.kt)、[LayerBackdrop.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/backdrops/LayerBackdrop.kt)、[LayerBackdropModifier.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/backdrops/LayerBackdropModifier.kt)、[CombinedBackdrop.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/backdrops/CombinedBackdrop.kt)、[CanvasBackdrop.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/backdrops/CanvasBackdrop.kt)。
- 源码：[HighlightModifier.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/highlight/HighlightModifier.kt)、[HighlightStyle.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/highlight/HighlightStyle.kt)、[ShadowModifier.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/shadow/ShadowModifier.kt)、[InnerShadowModifier.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/commonMain/kotlin/com/kyant/backdrop/shadow/InnerShadowModifier.kt)。
- Android 平台实现：[RuntimeShader.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/androidMain/kotlin/com/kyant/backdrop/RuntimeShader.kt)、[internal/RenderEffect.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/backdrop/src/androidMain/kotlin/com/kyant/backdrop/internal/RenderEffect.kt)。
- 示例组件：[LiquidButton.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/app/src/commonMain/kotlin/com/kyant/backdrop/catalog/components/LiquidButton.kt)、[LiquidBottomTabs.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/app/src/commonMain/kotlin/com/kyant/backdrop/catalog/components/LiquidBottomTabs.kt)、[LiquidToggle.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/app/src/commonMain/kotlin/com/kyant/backdrop/catalog/components/LiquidToggle.kt)、[LiquidSlider.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/app/src/commonMain/kotlin/com/kyant/backdrop/catalog/components/LiquidSlider.kt)、[InteractiveHighlight.kt](https://github.com/Kyant0/AndroidLiquidGlass/blob/2.0.2/app/src/commonMain/kotlin/com/kyant/backdrop/catalog/utils/InteractiveHighlight.kt)。

**Android 与 Compose**

- [Android：RenderEffect](https://developer.android.com/reference/android/graphics/RenderEffect)。
- [Android：RuntimeShader](https://developer.android.com/reference/android/graphics/RuntimeShader)。
- [Android：AGSL 着色语言](https://developer.android.com/develop/ui/views/graphics/agsl)。
- [Compose：GraphicsLayer](https://developer.android.com/reference/kotlin/androidx/compose/ui/graphics/layer/GraphicsLayer)。
- [Compose：Graphics modifiers](https://developer.android.com/develop/ui/compose/graphics/draw/modifiers)。

**光学与图形学背景**

- [Snell's law](https://en.wikipedia.org/wiki/Snell%27s_law)。
- [Cauchy's equation](https://en.wikipedia.org/wiki/Cauchy%27s_equation)。
- [Inigo Quilez：2D distance functions](https://iquilezles.org/articles/distfunctions2d/)。
