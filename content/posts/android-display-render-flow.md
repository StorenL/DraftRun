---
title: 十六毫秒之内：Android 显示与渲染流程
dek: 从 Choreographer 到 HWC 的一条链
excerpt: 日志里那句「Skipped 34 frames」背后，从应用的 UI 线程到屏幕真正发亮，中间要经过 Choreographer、RenderThread、BufferQueue、SurfaceFlinger 和 HWC。文中按这一帧的流向走一遍，指出每一段能卡在哪。
date: 2026-12-04
time: 01:04
minutes: 50
tag: Android
hot: true
note: 文中数值除标注来源外均为量级示意，不是任何具体设备的承诺值；trace 与日志是按真实格式改写的示例。
---
![封面：十六毫秒之内](/images/android-display-render-flow/00-cover.webp)

先看一条在卡顿日志里很常见的消息：

```text
Choreographer: Skipped 34 frames!  The application may be doing too much work on its main thread.
```

60Hz 的屏幕上，一帧 16.7 毫秒，34 个周期是 570 毫秒左右。这半秒多里，屏幕没有黑，也没有停在某一帧上不动：它照常每秒刷新 60 次，只是每一次从显存里取到的都是同一张旧画面。用户看到的是内容不跟手，系统记录的是“这段时间没有新帧提交”。

“主线程干了太多活”这句提示也只说对了一半。UI 线程确实是常见的一站，但从“应用决定画一帧”到“像素亮起来”，中间还要经过渲染线程（RenderThread）、GPU、SurfaceFlinger、HWC 和显示控制器。任何一级迟到，屏幕都只能继续显示旧内容。把这条链压成“主线程卡了”，就丢掉了定位问题用的坐标：知道卡，但不知道卡在哪一段、那一段原本有多少时间、下次改哪里。

下面按一帧经过的顺序走一遍。先建立整条链路的模型，再逐站看它做了什么、时间花在哪里、能出什么错；最后回到测量和优化，看看哪些数字是真的，哪些手段只是把成本挪到了别处。没有特别说明时，源码以 Android 15（`android-15.0.0_r1`）为准，和旧版本不一样的地方会单独标出来。

## 1. 先把“一帧”拆开

### 1.1 渲染、合成、显示：三个常被混用的词

日常讨论里，“渲染”经常被用来指整条链路：说“这个页面渲染慢”，可能指布局慢、可能指 GPU 画得慢、也可能指系统合成慢。这三种慢发生在不同的进程、不同的线程上，测法和改法都不一样。先把三个词分开：

- **渲染**：应用把自己要显示的内容变成一块 buffer 里的像素。包括 UI 线程把 View 树量好、摆好、把绘制命令录下来，也包括 RenderThread 带着 GPU 把命令变成颜色。
- **合成**：SurfaceFlinger 决定多个 surface 的 buffer 怎么合。状态栏、应用窗口、输入法、导航条各自是独立的 surface；能走 device composition 的直接交给显示控制器扫描，不能的才用 GPU 合成成一张 client target。只有后一种情况会产生一张“合成图”。
- **显示**：HWC 和显示控制器按屏幕的扫描时序，把合成结果输出到面板上。面板逐行扫描，像素依次亮起。

三个词对应三段流水线，也对应三种完全不同的故障：应用渲染慢，通常是主线程或 RenderThread 超时；合成慢，通常是 layer 太多、需要 GPU 合成、或者 SurfaceFlinger 被别的事情拖住；显示这一段应用几乎碰不到，但刷新率切换、面板扫描与响应时间会直接改变用户感知到的流畅度。

还有一个常见的混淆是“掉帧”和 FrameTimeline 里的 `Dropped`。屏幕每个刷新周期都会从某个 buffer 取内容显示，如果这一拍应用没交上新帧，屏幕不会空着，而是继续显示上一帧。所以多数“掉帧”在物理上并没有丢东西，只是新内容没赶上，这是口语里的说法。`Dropped` 是 FrameTimeline 的一个具体分类，指这一帧被更新的帧替换掉，两者的日志、trace 和修法都不一样。

### 1.2 一帧要走过五站

把一帧从产生到上屏经过的角色排开，大致是五站：

1. **应用主线程（UI 线程）**：处理输入和动画，执行 measure、layout，把这一帧要画的内容录成 display list。
2. **RenderThread 与 GPU**：同步 display list，光栅化成 GPU 命令，提交执行，最后把结果写进一块 buffer。
3. **SurfaceFlinger**：等到合适的时机取走 buffer，决定每个 layer 用哪种方式合成，把结果交给 HWC。
4. **HWC 与显示控制器**：把图层分配到硬件的 plane 上直接扫描输出，或者使用 SurfaceFlinger 用 GPU 合成好的 client target，按显示时序送出去。
5. **Panel**：按行扫描像素，液晶或 OLED 的响应时间让像素亮起来。

![一帧走过五站：应用画，系统合，屏幕扫](/images/android-display-render-flow/01-pipeline.webp)

同一帧依次经过五站；实际运行时，五站同时在处理不同的帧。

这五站构成三条并行的流水线：应用在画第 N+2 帧时，SurfaceFlinger 可能在合成第 N+1 帧，屏幕正在扫描第 N 帧。站与站之间用 buffer 交接，用 vsync 对齐。流水线是理解后面所有内容的基础：它既解释了为什么 Android 能把每一帧的成本摊到不同硬件上并行处理，也解释了为什么掉帧的定位不能只看某一级的时间。

### 1.3 16.7 毫秒是什么，不是什么

60Hz 的屏幕每 16.7 毫秒刷新一次，90Hz 是 11.1 毫秒，120Hz 是 8.3 毫秒。这个间隔决定了“一秒最多能显示多少帧”。它也是流水线的节拍，但不是某一级的完整预算：每一级能分到多少，由相位偏移和工作时长决定，不是直接拿帧间隔来分。

原因有两个。第一，一帧的成本被拆到了多个线程和进程上，UI 线程花掉的时间、RenderThread 花掉的时间、GPU 执行的时间、SurfaceFlinger 合成的时间，各自都有上限，而且其中一部分可以重叠。

第二，应用并不是在周期一开始就能拿到全部时间：vsync-app 把应用叫醒，vsync-sf 把 SurfaceFlinger 叫醒，两者之间有相位偏移；应用必须赶在 SurfaceFlinger 取用 buffer 之前把这一帧交出去，留给它的窗口由相位偏移和工作时长共同决定。Android 15 的默认配置下，60Hz 的 app 工作窗口约 16.7 毫秒（接近一个周期），90Hz 的默认值约 21.2 毫秒（来自单测里的默认相位）；厂商可以调整这些值，所以“高刷只剩 8.3 毫秒”的说法并不成立。

这也是“帧率”和“延迟”经常被混为一谈的地方。流水线越深、buffer 越多，吞吐越稳，但一帧从产生到上屏要跨过的周期也越多。一块 120Hz 的屏幕能让画面每 8.3 毫秒换一次，但用户手指到画面响应之间的延迟，可能仍然是五六十毫秒。掉帧影响的是“连不连续”，延迟影响的是“跟不跟手”，两者要分开测。

### 1.4 为什么要缓冲：解耦的代价

如果应用直接往屏幕上画，生产和消费必须严格同步：应用画的时候屏幕等，屏幕扫描的时候应用等，任何一方的抖动都会传导给对方。缓冲把两者解耦：应用画完一块就交出去，屏幕从另一块里取内容；两块可以同时被不同角色使用。

双缓冲时，应用要等 SurfaceFlinger 用完上一块才能拿到下一块；多一块可以周转，应用不必停在原地等，但屏幕上显示的内容会更旧一点。缓冲数量、取用时机、释放时机，是后面 BufferQueue 那一章要讲清楚的东西。

## 2. 节拍：vsync 与 Choreographer

先看驱动整条流水线的时钟。Android 的渲染被 vsync 牵着走：应用在 vsync 的节拍上醒来，画一帧，交出去；SurfaceFlinger 在另一个相位的 vsync 上醒来，取走上一拍交来的内容，合成，送屏。

### 2.1 硬件 vsync、两条软件节拍

面板的刷新是硬件行为：显示控制器每个周期从帧缓冲里取一行像素扫出去，扫完最后一行，再回到第一行。这个周期性的“回扫”时刻就是硬件 vsync 的来源。早期 Android 直接把硬件 vsync 分发给应用和 SurfaceFlinger，两边同时醒来，抢同一段 CPU 和 GPU。Android 4.1 引入 Project Butter 之后，系统开始在软件层重新分发 vsync，给应用和 SurfaceFlinger 不同的相位，这就是 vsync-app 和 vsync-sf 的由来。

![两个 vsync 与一次 doFrame](/images/android-display-render-flow/02-vsync-choreographer.webp)

上半部分是三条 vsync 信号，下半部分是 doFrame 里的五类回调与一个周期的时间账。

今天这条链路由 SurfaceFlinger 里的 Scheduler 管理。它从 HWC 拿硬件 vsync 的采样，用历史间隔预测下一次 vsync 的时间，再把预测结果按配置的相位偏移分发给应用和 SurfaceFlinger。应用收到的那条叫 vsync-app，SurfaceFlinger 收到的那条叫 vsync-sf。两条信号周期相同，相位错开；具体错开多少由设备厂商和当前刷新率决定，不是所有机器都一样。

相位偏移的意义在于给两级留出时间：应用先醒，画完把 buffer 交出来；SurfaceFlinger 后醒，取最新的 buffer 合成。如果应用和 SurfaceFlinger 同时醒，它们会在同一段时间里抢 CPU、抢 GPU、抢内存带宽，最后两边都变慢。

### 2.2 应用这一拍：Choreographer 的五类回调

应用侧接收 vsync 的是 Choreographer。它在每一拍里按固定顺序执行五类回调，这个顺序在 Android 15 的源码里写死在 `doFrame()` 中：

1. `CALLBACK_INPUT`：处理这一拍要消费的输入事件。触摸、按键从这里进入 View 树，成为后续布局和绘制的输入。
2. `CALLBACK_ANIMATION`：推进属性动画、ViewPropertyAnimator，以及通过 `Choreographer.postFrameCallback()` 注册的回调。
3. `CALLBACK_INSETS_ANIMATION`：推进窗口 inset 相关的动画，比如输入法弹出、手势条过渡。单独一批，避免和普通动画互相影响顺序。
4. `CALLBACK_TRAVERSAL`：执行 `ViewRootImpl.performTraversals()`，完成 measure、layout、draw。这一帧要画什么、画在哪里，在这一步定下来。
5. `CALLBACK_COMMIT`：在 traversal 之后收尾。比如自动填充（Autofill）会在这里提交这一帧的界面状态，保证它和刚画出来的内容一致。

前两类会改状态，第三类处理窗口尺寸相关的过渡，第四类才把改完的状态画出来，第五类收尾。顺序不能乱：如果先 traversal 再处理输入，这一拍的输入就要等到下一拍才能反映到画面上；如果 commit 提前，后面改的东西可能来不及进入这一帧。

在这之后，UI 线程把绘制任务交给 RenderThread，由它完成同步、光栅化和 GPU 提交。这段时间里 UI 线程并不一定闲等：多数情况下它在 sync 完成之后就返回消息循环，可以继续处理下一件事。细节放在应用侧那一章。

### 2.3 错过一拍之后

一个 vsync 周期里，应用要做的事包括输入、动画、布局、绘制、同步、光栅化、提交 buffer。如果这些工作在 SurfaceFlinger 取用 buffer 之前没做完，这一拍就没有新内容可选，屏幕继续显示上一帧。注意后果是“重复”而不是“空白”：用户看到的是画面停了一下，然后跳过去。

错过一拍不一定意味着后面每一拍都错过。Android 的渲染链路是流水线，某一拍迟到只影响那一拍对应的内容；如果下一拍按时完成，画面会接着更新。让用户感知明显的是连续错过：连续几拍没有新内容，画面看起来就是卡住了。`Skipped 34 frames` 这类日志统计的是主线程迟到了多少个 vsync 周期，而不是“丢了 34 张画”。

从下一章开始，进入应用侧，看一次 `invalidate()` 是怎么变成一块 buffer 的。

## 3. 应用侧：从 invalidate 到 display list

### 3.1 invalidate 与 requestLayout 只是约下一班车

在 View 上调 `invalidate()`，并不会立刻开始画。它做的是两件事：把这块区域标脏，然后确认有没有必要安排下一次遍历。`requestLayout()` 类似：向上把父节点标成需要重新布局，然后安排遍历。两个方法的终点是同一个地方：

```text
View.invalidate() / View.requestLayout()
  → ViewRootImpl.invalidateChildInParent() / requestLayout()
    → ViewRootImpl.scheduleTraversals()
      → Choreographer.postCallback(CALLBACK_TRAVERSAL, mTraversalRunnable, null)
```

`scheduleTraversals()` 里有两个细节，理解了后面会省很多事。

第一是去重。`mTraversalScheduled` 为 true 时再次调用直接返回。一个 vsync 周期里调了十次 `invalidate()`，最终只会安排一次 traversal；脏区域会合并（`ViewRootImpl.mDirty`），不是十次重绘。这也意味着，“少调 invalidate”本身不一定是优化，关键看有没有把不需要重绘的区域带进来。

第二是同步屏障。安排 traversal 的同时，`scheduleTraversals()` 往主线程消息队列里插了一个 sync barrier，把后面的同步消息挡住，只放行异步消息。Choreographer 把 vsync 事件转成一条异步消息（`setAsynchronous(true)`）投给主线程，doFrame 和 traversal 都在这条消息里执行，所以能穿过屏障，不用排在普通消息后面。这个设计的目的是让遍历不被普通消息排队拖后，而不是给应用开后门。

### 3.2 一次 performTraversals 做什么

`doTraversal()` 清掉挡住队列的屏障，然后调用 `performTraversals()`。这是应用侧一帧里最长的一个函数，但它做的事可以归成三件：

- **measure**：在首帧、窗口尺寸变化、布局标记存在时执行，把 View 树量一遍。外层 trace 叫 `measure`。
- **layout**：在布局请求存在时执行，把每个 View 的位置定下来。外层 trace 叫 `layout`。
- **draw**：调用 `performDraw()`，外层 trace 叫 `draw-<窗口 tag>`，进入绘制。

三个步骤有各自的条件，不是每帧都全部执行。只改颜色不涉及尺寸的动画，通常只走到 draw；只有布局条件（输入、窗口尺寸、insets、config 变化）成立时，measure 和 layout 才会跟着重跑。`dumpsys gfxinfo` 里的 `LAYOUT_MEASURE_DURATION` 和 `DRAW_DURATION` 就是从这三个位置量出来的。

measure 和 layout 是同步的、递归的、跑在 UI 线程上的：树的每一层都要参与，父容器要先知道子节点尺寸才能决定怎么摆。所以布局层级和重复测量是 UI 线程时间的两大来源，这一点在优化那一章还会回来。

### 3.3 硬件加速之后，draw 只“录”不“画”

应用默认开启硬件加速，这时 `onDraw(Canvas)` 里拿到的是 `RecordingCanvas`，不能直接写像素。它的行为是记录：`drawRect()` 记下一条矩形命令，`drawText()` 记下一段文字及其画笔参数，负责画像素的是 RenderThread。

整条录制链路大致是这样：

```text
ViewRootImpl.performDraw()
  → ThreadedRenderer.updateRootDisplayList()          // "Record View#draw()"
    → ViewRootImpl.draw() → View.draw(Canvas)
      → View.updateDisplayListIfDirty()
        → RenderNode.beginRecording()                  // 得到 RecordingCanvas
          → draw() / dispatchDraw()                    // 只记录，不出像素
        → RenderNode.endRecording()
      → ((RecordingCanvas) canvas).drawRenderNode(childNode)
```

每个参与绘制的 View 对应一个 `RenderNode`，子节点的 RenderNode 被父节点用 `drawRenderNode` 引用，最终由 `ThreadedRenderer` 的根节点把整棵树串起来。一次 traversal 结束后，UI 线程这边是一棵“这一帧应该画成什么样”的 display list 树，以及每个节点的脏标记，而不是像素。

录制的成本取决于这一帧脏了哪些节点、每个节点的绘制命令有多少。一个 View 被标脏，它自己的 display list 要重新录；如果它的父节点缓存还在，父节点不需要重录，只需要更新对子节点的引用。这是 display list 能省时间的地方：改一处，不必重录整棵树。

但“省”有边界。`invalidate()` 不带参数时会把整个窗口的 damage 标脏，这一帧整窗重绘；但 display list 仍然只重录被标脏的节点，父节点的缓存可以继续用。自定义 View 在 `onDraw()` 里创建对象、解析字符串、做复杂计算，成本全部落在录制阶段；“录得快”不等于“画得快”，只是把工作从 GPU 挪到了 UI 线程。`dumpsys gfxinfo` 里出现的 `Slow UI thread`，很多就是这一类。

### 3.4 软件层与硬件层：两种缓存，两种代价

`View.setLayerType()` 提供了两种层，它们经常被混着讲。

- `LAYER_TYPE_SOFTWARE`：把 View 画进一张 Bitmap（drawing cache），每帧把这张 Bitmap 贴到 canvas 上。它适合内容几乎不变、又被频繁重绘的节点，但每帧多一次贴图，Bitmap 还占内存；在硬件加速的界面里混用软件层，等于把一部分绘制打回 CPU。
- `LAYER_TYPE_HARDWARE`：把 View 的 display list 缓存成 GPU 侧的一个离屏 layer，内容不变时可以复用渲染结果，不重录也不重画。代价是多一张 texture 的内存，以及内容变化时仍要重画一遍。

两种层的共同问题是“缓存失效时更贵”。滚动列表里给每个 item 开硬件层，通常得不偿失：每一层都要占显存，第一次还要单独渲染，最后收益抵不过开销。这类手段需要先确定“这个节点的内容确实稳定、重绘确实贵”，再决定要不要用。

### 3.5 录制结束，交给 RenderThread

`performDraw()` 的最后一步是 `ThreadedRenderer.draw()`：它先更新根 display list，然后把一份 `FrameInfo` 和 display list 一起交给 `syncAndDrawFrame()`。从这一行开始，应用侧的工作从 UI 线程换到了 RenderThread。

接下来是 RenderThread 的一帧：同步、光栅化、提交 buffer。

## 4. RenderThread 与 GPU：从 display list 到 buffer

![应用侧：UI 线程录，RenderThread 画](/images/android-display-render-flow/03-app-threads.webp)

两条泳道对应应用侧的两条线程：UI 线程把这一帧录成 display list，RenderThread 把它变成 GPU 命令并提交；UI 线程只在 sync 阶段等待。

### 4.1 syncAndDrawFrame：UI 线程停在哪

`syncAndDrawFrame()` 的调用链是：

```text
ThreadedRenderer.draw()
  → HardwareRenderer.syncAndDrawFrame(frameInfo)       // JNI
    → RenderProxy::syncAndDrawFrame()
      → DrawFrameTask::drawFrame() → postAndWait()
```

`postAndWait()` 做两件事：把 `DrawFrameTask::run()` 投到 RenderThread 的任务队列，然后在条件变量 `mSignal` 上等待。UI 线程就停在这里。

RenderThread 被唤醒后执行 `run()`，第一步是 `syncFrameState()`：把 UI 线程这一帧的 RenderNode 树状态同步过来，把挂起的纹理上传执行掉，准备绘制所需的上下文。同步完成后，它会检查纹理缓存是否够用（`TreeInfo::prepareTextures`）。够用，就在开始 `context->draw()` 之前先把 UI 线程放行；不够用，就等纹理处理完再放行。

这个顺序很关键：**UI 线程等的是“树同步完成”，不是“整帧画完”，也不是“GPU 完成”。** 一帧的绘制命令提交出去之后，UI 线程已经在处理下一个消息了。这也是为什么主线程监控里看不到 GPU 的时间：它本来就不在 UI 线程上。

`syncAndDrawFrame()` 会返回几个状态位：`SYNC_OK`、`SYNC_REDRAW_REQUESTED`、`SYNC_FRAME_DROPPED` 等。如果返回了“需要重绘”，UI 线程会再安排一次 traversal；如果这一帧被丢弃（比如 surface 丢失），UI 线程也会得到通知。注意这里的“fence”容易误会：UI 线程等的是条件变量，不是 GPU fence；`HardwareRenderer.fence()` 的语义是“把 RenderThread 的队列排空”，也不是 GPU 完成。显式等 GPU 的路径只在 readback、截图和少数调试开关里出现。

### 4.2 RenderThread 的一帧

RenderThread 本质是一个带 Looper 和任务队列的线程，优先级被设成显示相关的档位。它的一帧大致是：

```text
DrawFrameTask::run()                 // trace: DrawFrames <vsyncId>
  → syncFrameState()                 // trace: syncFrameState
    → prepareTree()：遍历 RenderNode，上传纹理，处理脏区
  → unblockUiThread()
  → CanvasContext::draw()            // trace: Drawing <l,t,r,b>
    → RenderPipeline::draw()          // Skia（GL 或 Vulkan 后端）
    → flush commands
  → swapBuffers()                    // draw 里先 flush commands，再进入 swapBuffers
    → EglManager::swapBuffers() → eglSwapBuffersWithDamageKHR()
      → BufferQueueProducer::queueBuffer()
```

这条链上的每一段都会往 `FrameInfo` 里写时间戳，包括同步入队、同步开始、开始下发绘制命令、swapBuffers、GPU 完成、buffer 出队和入队耗时、上屏时间。`dumpsys gfxinfo framestats` 和 Macrobenchmark 的 `frameDurationCpuMs`、`frameOverrunMs` 都建立在这些时间戳上，具体怎么读，后面讲测量时再说。

`CanvasContext::draw()` 里有几件事值得单独指出：

- **光栅化在 RenderThread 上，不在 UI 线程上。** UI 线程录 display list，RenderThread 把它翻译成 Skia 的 draw op 和 GPU 命令。这是 Android 5.0 引入 RenderThread 的核心动机：把可以并行的光栅化从主线程拿出去。
- **首帧成本不是均匀分布的。** 第一次用某个 shader、第一次上传某张大图、第一次创建离屏 layer，都会在对应的那一帧产生一次性的额外开销。这类卡顿的特点是“只在第一次出现”，但发生在冷启动、页面首次进入、视频首帧这些用户最敏感的时刻。
- **`swapBuffers()` 是提交，不是上屏。** 它把这一帧的绘制结果写进当前 buffer，并把它交给 BufferQueue；上屏要等 SurfaceFlinger 合成和显示控制器扫描。
- **`queueBuffer()` 之后，应用不再拥有这块 buffer。** 它什么时候回到应用这一侧，取决于 SurfaceFlinger 什么时候用完并释放。三块 buffer 的流转就是围绕这件事展开的，后面讲 BufferQueue 时展开。

### 4.3 GPU 侧的成本从哪里来

GPU 的时间不像 CPU 那样有现成的“线程时间”可看，它的成本主要来自三类工作：

第一类是**填充率**。屏幕上的像素要一笔一笔画出来，全屏背景、半透明遮罩、大图叠加，都会让同一块像素被反复着色和混合。这就是过度绘制（overdraw）。Android 系统里打开“调试 GPU 过度绘制”后，颜色越深表示这个像素被画得越多；它不是问题本身，但能告诉你哪块区域的绘制是浪费的。

第二类是**纹理与带宽**。图片解码成 Bitmap 之后，第一次使用时需要上传到 GPU 纹理；大图、频繁的图片切换、每帧新建 Bitmap，都会把上传成本和显存带宽压力堆到 RenderThread 上。`dumpsys gfxinfo` 把 `Sync` 阶段的耗时单列成“Slow bitmap uploads”，对应的就是这类问题。

第三类是**额外的渲染通道**。阴影、圆角裁剪、模糊、`RenderEffect`、alpha 层，很多效果要求先把一段内容画到离屏 buffer，再做一次后处理，最后合成回来。一层效果可能是一个额外的 render pass；嵌套几层，成本很快就不线性了。官方对窗口模糊的说明写得很直白：模糊很贵，低端设备可能因此掉帧。

理解这三类成本，比记住任何“GPU 优化十条”有用。它们对应不同的修法：填充率问题改遮挡关系和过度绘制，纹理问题改解码与缓存策略，额外通道问题改效果的实现方式或出现时机。

### 4.4 交出去之后：BLAST 的一个事务

RenderThread 的 `swapBuffers()` 走到 EGL 驱动内部，最终调用 `BufferQueueProducer::queueBuffer()`，把 buffer 放进队列。

对普通的 Surface 来说，这一步就结束了；对窗口 Surface 来说，buffer 还要和位置、大小、damage 这些属性一起原子地交给 SurfaceFlinger。这套机制叫 BLAST，完整的过程放在 5.4 节。

从应用侧看，一帧到 `queueBuffer` 并提交事务就算结束了。之后 buffer 何时被 latch、何时被合成、何时上屏，应用只能通过异步回调和 FrameTimeline 知道；buffer 离开应用进程之后的那半边，由 SurfaceFlinger 接手。

## 5. BufferQueue 与 BLAST：三块 buffer 的分工

### 5.1 生产者和消费者

应用画出来的每一帧，最终都要放进一块可以被别处读走的图形缓冲区。Android 用 BufferQueue 管理这件事：一端是生产者，往里放已经画好的 buffer；另一端是消费者，从中取出来使用。对普通窗口来说，生产者是应用进程里的 Surface；消费链的末端是 SurfaceFlinger，但中间那一层消费者是应用进程里的 `BLASTBufferQueue`。

BufferQueue 本身不生产 buffer，也不关心 buffer 里画了什么。它维护的是一组槽位，记录每块 buffer 当前归谁、内容是否可读、有没有 fence 还没结束。

应用要画新一帧时先 `dequeueBuffer()` 拿一块空闲的，画完 `queueBuffer()` 还回去；`BLASTBufferQueue` 作为消费者 `acquireBuffer()` 取走，把 buffer 和属性打包成事务交给 SurfaceFlinger。SurfaceFlinger 在 commit 时把 buffer 收进对应的 layer，合成并 present 之后按 release fence 通知可以归还，`BLASTBufferQueue` 再 `releaseBuffer()` 放回队列。一进一出，所有权在应用、队列和 SurfaceFlinger 之间转移。

窗口 Surface 的队列实例在应用进程里，由 `BLASTBufferQueue` 持有；但队列里的 buffer 最终要交给 SurfaceFlinger，所以跨进程的那一段由 BLAST 以事务的形式传递。SurfaceView、ImageReader、SurfaceTexture 这些路径的消费者各自不同，队列结构相似，所有权转移的规则也相似。

### 5.2 四个状态和两根 fence

BufferQueue 里的一块 buffer 只会在四个状态之间流转：

- **FREE**：空闲，可以被生产者 dequeue。
- **DEQUEUED**：生产者拿着，正在往里写。
- **QUEUED**：已经交给队列，等消费者取。
- **ACQUIRED**：消费者拿着，正在读或者正在被合成。

四个是常规状态；另有一种 SHARED 模式，表示这块 buffer 同时被多个消费者共享，普通窗口路径很少用到。

状态之外还有两根 fence。生产者画完一帧时，GPU 的写入可能还没完成，`queueBuffer()` 会带上一根 acquire fence，表示“等这根 fence 信号了，内容才算可读”。消费者用完一块 buffer 时，也可能还有 GPU 读取没有结束，`releaseBuffer()` 带上一根 release fence，表示“等这根 fence 信号了，生产者才可以覆写”。

有了 fence，双方都不必真的停在那里等对方。生产者提交后可以立刻去拿下一块，消费者拿到 buffer 时先等 fence，而不是在 `queueBuffer()` 里阻塞。这是理解异步渲染的基础：**帧的交接是“带条件的指针传递”，不是“数据拷贝完成”。**

### 5.3 三缓冲从哪来

BufferQueue 里有多少块 buffer，并不是写死的 3。对窗口来说，SurfaceFlinger 会根据测量到的 present 延迟反推合适的数量：应用需要足够多的 buffer 来覆盖“自己正在画、上一块在队列里等、再上一块正在被合成或显示”这三种并行状态。BLAST 的生产者端默认允许同时 dequeue 两块，SurfaceFlinger 一侧再按 present 延迟算它最多能同时持有几块。按默认配置推算，常见手机窗口上同时在飞的 buffer 约 3 块；实际数量随 present 延迟和设备配置变化，没有采集过机型数据。

用两块会怎样？应用画完一块交出去，下一帧必须等 SurfaceFlinger 把上一块还回来才能开画。如果 SurfaceFlinger 这一拍忙了一点，应用就只能在 `dequeueBuffer()` 里等，白白浪费一个周期。三块让应用多一个周转位置：它画新帧时，上一帧可能还在队列里，上上帧正在被合成或显示，不必停下来等。

代价是延迟和内存。队列里积压的帧越多，屏幕上显示的内容离应用当前状态越远。缓冲数在“少等一次”和“多晚一帧”之间做取舍：数量少，延迟低，但下游一抖就更容易把应用拖住；数量多，抗抖动，但显示的内容更旧。具体数量由系统决定，应用控制不了。

三缓冲还带来一个容易被误判的现象：**帧率平滑但每帧都晚。** 当某一帧意外变长，后面的 buffer 会在队列里排队，每一帧都比预期晚一个 vsync 上屏。这时候用帧率统计看，画面可能非常稳定；用 end-to-end 的时间看，每一帧都是迟到的。FrameTimeline 把这类情况单独归为 BufferStuffing（或 SurfaceFlingerStuffing），原因就在于“看起来不卡，但已经不跟手了”。

![BufferQueue：三块 buffer 的交接站](/images/android-display-render-flow/04-bufferqueue.webp)

三块 buffer 在显示侧、SurfaceFlinger 和应用之间轮转；图里用 3 块是按默认配置推算的示意，实际数量由系统和设备决定。

### 5.4 BLAST 在队列里做的事

BLAST 这一层把队列和 SurfaceControl 连起来。应用侧看到的是 `Surface`，`queueBuffer()` 进入的是 `BufferQueueProducer`，队列照常工作；不同之处在于，消费者 `BLASTBufferQueue` 收到 buffer 到达的回调后，会把这次 buffer 和它的元数据（damage、位置、变换、frame timeline 信息等）一起组装进一个事务，再交给 SurfaceFlinger。

这层封装解决了两个老问题：

- **buffer 和属性的原子性**：以前 buffer 通过队列走、属性通过事务走，两者可能在 SurfaceFlinger 眼里不是同一时刻的状态。BLAST 把它们绑成一次提交，SurfaceFlinger 看到的永远是配套的一组。
- **提交时机可延后**：应用可以先把事务攒着，等到该提交的时候（比如同一批 Surface 的同步事务）一起发出去，而不是每改一个属性就发一次。`SurfaceSyncGroup` 这类机制就是围绕这个能力做的。

从性能角度看，BLAST 让应用侧的提交路径变长了：多了一次事务组装和一次 Binder one-way 调用。但它换来的是 SurfaceFlinger 侧更少的“半新半旧”状态和更确定的 latch 时机。对应用开发者来说，这段通常是透明的；在 trace 里，它表现为 `queueBuffer` 之后紧跟着的 `BBQ_` 内部 slice 和 `Transaction::setFrameTimelineInfo` 之类的 instant 事件。

### 5.5 应用能感知到的背压

BufferQueue 是有限的，所以它天然会把下游的压力传回上游。SurfaceFlinger 合成慢、屏幕刷新慢、应用连续几帧画得慢，最终都会表现为队列里没有空闲 buffer，`dequeueBuffer()` 开始等待。RenderThread 停在 dequeue 上，UI 线程可能在 sync 上跟着停，严重的时候用户就能感觉到“滑不动”。

在 trace 里看这一段，最直接的信号是 RenderThread 上的 `dequeueBuffer` slice 变长，或者 `dumpsys gfxinfo framestats` 里的 `DequeueBufferDuration` 变大。它说明问题不在这一帧本身，而在下游：要么 SurfaceFlinger 没来得及释放，要么显示这一侧被拖住了。把 dequeue 的等待误判成“应用绘制慢”，是读 trace 时很常见的一个错误。

buffer 交到 SurfaceFlinger 之后，下一件事是决定每个 layer 怎么合。

## 6. SurfaceFlinger：把多个 surface 合成一张图

### 6.1 SF 的一帧从哪里开始

SurfaceFlinger（下文简称 SF）是独立进程。它的主线程由 Scheduler 驱动，按 vsync-sf 的节拍醒来（比硬件 vsync 略早，留出合成时间），开始处理这一帧。主线程做的事可以归成两段：

- **commit**：把满足条件的事务应用掉，更新每个 layer 的状态，处理显示配置变化。
- **composite**：为每个显示建设这一帧的合成计划，决定哪些 layer 走硬件直出、哪些走 GPU 合成，然后交给 HWC present。

除了主线程，SurfaceFlinger 里还有几个角色：RenderEngine 负责 GPU 合成，跑在自己的线程上；HWC 的回调和 vsync 从 composer 侧进来；Android 15 里还有 background executor 处理一些可以异步的工作。这些线程的名字可以不管；要紧的是，SurfaceFlinger 也是流水线上的一级，有自己的 deadline，也会迟到。

还有一点容易忽略：合成并不总是产生一张统一的图。如果所有 layer 都能走 device composition，显示控制器直接扫描各层 buffer，不存在一张“合成结果”；只有出现 client layer 时，才会用 GPU 合成出一张 client target。

### 6.2 事务与 latch：应用说“下一帧用这块”

应用提交的 buffer 和属性会先打包成事务，送到 SurfaceFlinger 的事务队列里，不会直接改到屏幕上。这些事务到达的时间是任意的，可能分散在一帧的各个时刻。SurfaceFlinger 在每帧 commit 的阶段，把队列里攒下的事务取出来应用；涉及新 buffer 的事务，会让对应 layer 在随后被 latch 到当前显示内容。

commit 是一个快照语义：这一帧生效的是“这一刻满足条件的那批事务”，不是一条条实时生效。所谓满足条件，包括 buffer 的 acquire fence 已经 signal、desiredPresentTime 已到、要求的 barrier 已经满足等；没 ready 的事务会留在队列里等下一个 vsync 再判定。这样同一帧里不会出现一半新、一半旧的状态。

commit 之后到达的事务，也要等下一帧。应用必须赶在 SurfaceFlinger 取用之前把 buffer 和事务交出去；晚了就是晚一帧，不是晚一点。

BLAST 带来的那个事务也在这里被消费：`BLASTBufferQueue` 在应用进程里把 buffer 和属性打包成 `SurfaceControl.Transaction`，通过 Binder 送到 SurfaceFlinger；SurfaceFlinger 在 commit 时把 buffer 收进对应的 layer，随后 latch 成当前显示 buffer。从这一刻起，这块 buffer 的所有权转到 SurfaceFlinger 一侧，应用要等 release fence 才能再次使用它。

还有一类同步机制用于把多个更新绑在一起：窗口侧用 `SurfaceSyncGroup` 把多个 surface 的更新组织成一次原子提交；SurfaceView 侧用 BLAST 的 sync transaction，把一个 buffer 和调用方后续要一起生效的元数据合并进同一条事务，靠 barrier 和帧号保证顺序。它们解决的都是多 surface 的一致性问题，代价是提交会等到最慢的那个参与者。

### 6.3 合成：device 与 client 的取舍

合成一帧时，SurfaceFlinger 面对的是一个按 z 序排好的 layer 列表和每个 layer 的 buffer。它需要决定每个 layer 用哪种方式合。这个决定由 HWC 参与：

1. SurfaceFlinger 把所有 layer 的状态交给 HWC 的 validate。如果这一帧没有 client composition、时间也允许，它可以跳过 validate，直接走 `presentOrValidateDisplay`。
2. HWC 逐个检查，返回哪些 layer 必须改成 client 合成。
3. SurfaceFlinger 对 client 部分用 RenderEngine 在 GPU 上合成到一张 client target，然后把 client target 和其余 device layer 一起交给 HWC present。

device composition 的成本在显示控制器里，GPU 不参与；client composition 的成本在 GPU 和内存带宽上。哪条路更快、更省电，取决于当帧的图层组合和硬件能力。下一章会从 HWC 的角度再展开。

![SurfaceFlinger：把多块 buffer 合成一张图](/images/android-display-render-flow/05-surfaceflinger.webp)

上半部分是事务从应用到 SurfaceFlinger 的路径，下半部分是 device composition 与 client composition 的分岔；走哪条由 HWC 的 validate 结果和当帧图层组合决定。

### 6.4 present 与 fence

合成完成后，SurfaceFlinger 调 HWC 的 present，把这一帧交给显示控制器。HWC 返回两样东西：

- **present fence**：在 vsync 边界上 signal，FrameTimeline 把它当作这一帧实际上屏的时间。
- **release fence**：每个 layer 的 buffer 对应的 fence，信号表示 SurfaceFlinger 已经用完这块 buffer，可以还给应用。

SurfaceFlinger 不会停下来等这些 fence。它把 fence 挂到队列和 FrameTimeline 上，继续处理下一帧；应用侧通过 BufferQueue 的 release 回调拿到 buffer 的归还通知。这就是异步流水线的最后一段：谁都不等谁，靠 fence 传递“什么时候可以安全使用”的信号。

### 6.5 FrameTimeline：在 SurfaceFlinger 侧记一笔账

SurfaceFlinger 是 FrameTimeline 的数据源头之一。应用在提交 buffer 时会带上 frame timeline 信息（vsyncId、预期上屏时间等），SurfaceFlinger 在合成和 present 时把这些信息和实际时间对上，生成 SurfaceFrame 与 DisplayFrame 的记录。present 时间和预测时间的偏差决定了这一帧是否 jank（present 偏离预期）、jank 算在谁头上。

这些记录怎么读，等测量那一章再展开。有一点是确定的：**“谁迟到了”这个问题，最终是靠 SurfaceFlinger 侧的实际 present 时间和预测时间对齐来回答的。** 应用侧的 trace 再详细，也只能说明自己这一段；上屏的真值在 SurfaceFlinger 和 HWC 这一侧。

### 6.6 多显示与虚拟屏

一个 SurfaceFlinger 进程可以同时管理内屏、外接屏和虚拟屏（录屏、投屏）。虚拟屏没有自己的 vsync，所以由内屏的 vsync 触发所有显示的合成；多块屏的提交节奏由 pacesetter/follower 模型协调。外接屏接入时，系统还会把刷新率限制在 59 ~ 61Hz 附近，避免多屏同步抖动。

这些机制对普通应用基本透明，但会影响帧的节奏：投屏、录屏、折叠屏切换都可能让同一帧的合成路径变长。遇到“只有投屏时才卡”的问题，方向通常在这里，而不是应用自己的绘制代码。

## 7. 显示这一侧：HWC、显示控制器与屏幕

### 7.1 HWC 的职责边界

SurfaceFlinger 合成完一帧之后，不会自己把像素送到屏幕上。它把这一帧的图层列表和各自的 buffer 交给 HWC（Hardware Composer），由 HWC 决定怎么显示。HWC 是一个 HAL，从 Android 13 起使用 AIDL 定义（composer3），实现通常由 SoC 或显示驱动厂商提供。

HWC 在一帧里做两件事：validate 和 present。validate 阶段，SurfaceFlinger 把完整的 layer 列表交过去，HWC 逐个检查，告诉它哪些 layer 可以走硬件直出（device composition），哪些必须由 GPU 先合成好再交过来（client composition）。present 阶段，HWC 把最终结果交给显示控制器，并返回一根 present fence，表示这一帧实际上屏的时刻。

有一点容易被误解：HWC 接口里只有“layer”这个概念，没有 plane、CRTC、DSI 这些词。plane 的数量、格式支持、缩放能力都在厂商的 HWC 实现和显示控制器里，AOSP 看不到。`OverlayProperties` 是少数能摸到硬件能力的接口，它列出支持的 buffer 组合（像素格式、标准、传输函数、范围）和混合色彩空间支持，但仍然不告诉你“有几个 plane”。所以“为什么这一层掉到了 GPU 合成”，在 AOSP 层只能看到“HWC 请求改成 client”，具体理由要问厂商实现。

### 7.2 合成方式：device 与 client

两种合成方式的差别，直接对应两种成本结构。

**device composition**：HWC 把 layer 直接分配给显示控制器的 plane，显示控制器扫描时从各层 buffer 里取像素，在硬件里完成混合、缩放、色彩转换。GPU 不参与，也不需要额外的一块合成目标 buffer，功耗和带宽都低。它是首选路径，前提是硬件能力够：plane 数量够、格式支持、缩放比例在范围内、混合方式支持、没有需要 GPU 才能做的效果。

**client composition**：SurfaceFlinger 先用 RenderEngine 在 GPU 上把这一组 layer 合成到一张 client target 里，再把这张 target 交给 HWC 显示。它多了一次 GPU 渲染、一块额外 buffer 的写入与读取，以及相应的带宽和功耗。但它不受 plane 数量和硬件混合能力的限制，能做模糊、圆角、色彩空间转换这些显示控制器做不了的事。

AOSP 里能看到一些明确会把 layer 推到 client 的条件：secure layer 出现在非 secure 输出上、buffer 的 transform 非法、layer 的 dataspace 不被输出支持、存在背景模糊、HDR 合成超出输出能力。此外还有 HWC 在 validate 时自己请求的变更，理由在厂商实现里。实际设备上，“这一屏有几层、每层有没有特效”比“代码写得快不快”更能决定合成走哪条路。

当 client composition 变多，SurfaceFlinger 的 GPU 时间和内存带宽会上升，表现为 SF 侧迟到（FrameTimeline 里的 `SurfaceFlingerGpuDeadlineMissed`）。这时候优化应用自己的绘制是没用的，得从图层结构或效果上想办法。

### 7.3 显示管线：从 plane 到像素

HWC 之下是显示控制器（很多 SoC 里叫 DPU）、编码器、MIPI DSI 或 DP 链路，以及最终的面板。AOSP 的 HWC 接口里没有这些名字，它们是内核 DRM/KMS 和厂商驱动的领域；但它们的时序决定了“什么时候上屏”。

大致结构是：显示控制器有若干 plane，每个 plane 可以绑定一块 buffer，并按位置、大小、格式做混合；一个 CRTC 负责一个显示通道的时序；编码器把并行的像素数据转成 DSI 或 DP 的串行信号；面板收到信号后逐行扫描，像素依次亮起。一帧扫完回到第一行，就是一次硬件 vsync。

这套时序带来两个直接后果。第一，屏幕永远在扫描，不会等应用：没有新帧就重复扫旧 buffer。第二，任何“换 buffer”的动作都必须在扫描到那一行之前完成，否则会出现撕裂。双缓冲的限制就在这里：正在被扫描的 buffer 不能改，所以至少要有一块后备 buffer 给下一帧；换 buffer 的时机被限制在 vsync 边界附近。

刷新率改变的是扫描节奏。60Hz 一屏 16.7 毫秒，120Hz 一屏 8.3 毫秒；但扫描得快不等于有新内容。如果应用只按 60fps 出帧，display 又保持在 120Hz，屏幕会把同一帧扫两遍，用户看到的仍然是每秒 60 个不同的画面。

![最后一公里：从 HWC 到面板](/images/android-display-render-flow/06-hwc-display.webp)

一条扫描路径：图层和合成结果交给 HWC，显示控制器按 plane 取像素，经 DSI 送到面板逐行扫描。

### 7.4 刷新率不是应用能直接命令的

应用可以表达对刷新率的偏好，但不能直接命令硬件。这条链路是投票制的：

- 应用侧可以设置 `WindowManager.LayoutParams.preferredRefreshRate`、`preferredDisplayModeId`，或者在 Surface 上调用 `Surface.setFrameRate()`（Android 11 起的两参版本，Android 12 起有三参版本带切换策略）。
- 窗口和 Surface 的帧率偏好先落到 SurfaceFlinger 侧的 layer 投票上：`Surface.setFrameRate()` 经 `BLASTBufferQueue` 提交一次事务过去，窗口的偏好则由 `ViewRootImpl` 写进 `SurfaceControl.Transaction`；`RefreshRateSelector` 汇总这些 layer 投票。
- 另一条线是 `DisplayModeDirector`：它收集系统与窗口策略的投票（优先级 0 到 20，其中应用请求占其中几级），汇总成 `DesiredDisplayModeSpecs` 交给 SurfaceFlinger。两条线在 SF 汇合，最后由 `DisplayModeController` 通过 HWC 发起模式切换。

模式切换分无缝和非无缝。同一 config group 内切换通常是无缝的，画面不中断；跨 group 或者分辨率变化会触发显示重建，可能出现短暂黑屏。应用可以表达“只在能无缝切换时才切”，但这只是投票里的一个偏好，最终由系统策略决定；Android 15 的 SurfaceFlinger 在发起切换时甚至固定传 `seamlessRequired=false`，把无缝与否交给 HWC 自行决定。

Android 15 还引入了 ARR（Adaptive Refresh Rate）：面板的 display vsync 和刷新率解耦，同一个 display mode 里可以按内容节奏切换刷新率，前提是面板支持。HAL 侧用 `VrrConfig` 表达最小帧间隔和帧间隔到刷新周期的映射，SF 通过 `notifyExpectedPresent` 提前告知预计上屏时间。到 Android 16，应用侧才有查询和建议 API（`Display.hasArrSupport()`、`Display.getSuggestedFrameRate()` 等，部分仍受 flag 控制）。这部分还在演进，不同设备的实现差异很大。

### 7.5 功耗、热与延迟

显示是手机上最耗电的部件之一。刷新率越高、亮度越高，功耗越大；面板自刷新的具体分档由面板决定。系统的对策是把刷新率和显示状态都纳入统一管理：`DisplayPowerController` 负责电源状态与亮度决策，环境光用于自动亮度，热状态用于限制亮度和刷新率；`DOZE`、`DOZE_SUSPEND` 这些状态允许设备接管显示、降低刷新；面板侧的 PSR（Panel Self Refresh）能让静态画面时少刷新，但 AOSP 里没有 PSR 这个符号，框架能看到的只是 idle timer 和 `onVsyncIdle` 回调。

热节流会直接压刷新率。皮肤温度到临界值时，`DisplayModeDirector` 会把刷新率上限压到 60Hz；低电量模式也会做同样的限制。这就是为什么“同一台机器，玩久了变卡”不一定是应用变慢，可能是系统主动降了刷新率。

延迟是另一条线。用户触摸屏幕到看到响应，中间要经过输入分发、应用在下一个 vsync 开始渲染、SurfaceFlinger 合成、HWC 在再下一个 vsync present、面板扫描和像素响应。官方文档的口径是“应用与 SurfaceFlinger 的总耗时通常小于 33 毫秒”，因此可以把应用的 vsync 相位提前来降低延迟；但流水线的下界仍然是两帧左右。高刷新率压缩的是帧间隔和相位，并不会把两帧的下界变成一帧。这也是为什么 120Hz 手机上的滑动看起来更顺，但触摸响应的改善没有帧率翻倍那么夸张。

### 7.6 显示侧能改的与不能改的

应用在显示这一侧能做的事有限：表达帧率偏好、减少需要 GPU 合成的图层与效果、避免在低端机上强推高刷。决定显示行为的是 HWC、显示控制器、面板和系统策略，这些不是应用能控制的。

因此在应用侧反复优化代码，收益常常接近于零：瓶颈在 SurfaceFlinger 的 GPU 合成，或者系统把刷新率压到了 60Hz。把这些断点整理成几种典型形态，问题就清楚多了。

## 8. 掉帧的四种断点

前面按链路讲了每一级在做什么。真到定位问题时，面对的是反过来的问题：这一帧迟到了，该去查哪一级？把常见的现场归归类，大致有四种形状。

![同一帧迟到，断点可能在四处](/images/android-display-render-flow/07-jank-breakpoints.webp)

四条时间线对应四种典型现场。判断顺序是先看应用侧的 Actual 是否晚于 Expected，再看 SurfaceFlinger 的 JankType 细分，最后结合 dequeue 等待和 HWC 的合成方式。

### 8.1 应用主线程超时

最熟悉的一种。`Choreographer#doFrame` 比预期晚开始，或者在内部执行了很长时间，后面的 sync、绘制、queueBuffer 全部顺延，最终错过 SurfaceFlinger 的取用时刻。trace 上的特征是 doFrame 本身很宽，里面通常能看到 measure、layout、draw 中的某一段异常长；RenderThread 的 `DrawFrames` 可能正常，只是起点晚了。

常见原因集中在主线程：布局层级深、重复 measure、`onDraw()` 里做重活、主线程同步 IO、等锁、频繁 GC、跨进程调用阻塞。这类问题用 `dumpsys gfxinfo` 的 `LAYOUT_MEASURE_DURATION` 和 `DRAW_DURATION` 就能做初步归因，再到 Perfetto 里看具体是哪一段。

### 8.2 RenderThread 或 GPU 超时

主线程按时交出了 display list，但 RenderThread 画不完。trace 上的特征是 UI 线程的 doFrame 正常，`DrawFrames` 很宽，或者 `Drawing`/`flush commands` 很长，queueBuffer 晚于预期。这种情况在应用侧尤其容易被漏掉，因为主线程监控看到的是一切正常，而用户已经感觉到卡了。

常见原因有过度绘制、大图纹理上传、首次使用某个效果的 shader 编译、模糊和阴影这类离屏渲染。它们有的是一次性成本（首帧、首次进入页面），有的是每帧成本（持续的过度绘制）。区分方法是看它出现在所有帧还是只在特定帧。

### 8.3 SurfaceFlinger 合成超时

应用和 RenderThread 都按时交了，SurfaceFlinger 自己没赶上。trace 上的特征是 SF 的 `composite` 拉长，或者这一帧从 device composition 掉到了 client composition，GPU 合成时间上升。FrameTimeline 会把这类归到 `SurfaceFlingerCpuDeadlineMissed` 或 `SurfaceFlingerGpuDeadlineMissed`。

原因大多和图层结构有关：可见 layer 太多、有全屏模糊或大量圆角、HWC 的 plane 不够用、GPU 同时被应用的重负载占着。这类问题在应用侧通常表现为“我什么都没改，怎么突然卡了”，因为触发点可能是一个新加的悬浮窗、一个半透明遮罩，或者系统另一处的动画。

### 8.4 Buffer 调度：饥饿和堆积

第四种的根源在队列本身，不在某一级的计算。

**饥饿**：应用想画，但 `dequeueBuffer()` 拿不到空闲 buffer，因为前面几块都还被 SurfaceFlinger 或显示侧持有。trace 上 RenderThread 会停在 dequeue 上，`dumpsys gfxinfo` 的 `DequeueBufferDuration` 变大。它说明下游没释放，问题不一定在应用。

**堆积**：某一帧意外变长之后，队列里积了几帧，后面每一帧都在排队，画面上看是稳定的帧率，但每一帧都比预期晚一个 vsync 上屏。FrameTimeline 把这类归为 `BufferStuffing` 或 `SurfaceFlingerStuffing`。它是最容易被“帧率正常”骗过去的一种，因为帧率统计确实好看。

### 8.5 不属于上面四类的两类

第一类是系统侧和输入侧。`system_server` 忙、输入分发排队、窗口事务卡住，都会让应用“还没开始画就已经晚了”。这类问题在应用 trace 里表现为 doFrame 的起点晚于预期，但应用自己的线程并没有明显耗时；要开 `wm`、`input`、`sched` 这些 category 才能看到上游。

第二类是显示和策略侧。刷新率切换、热节流、低电量模式都会改变帧预算；`DisplayHAL` 和 `PredictionError` 这类 jank 又常常和用户感知不成正比。判断它们要看 FrameTimeline 的 JankType，而不是只看“这一帧有没有红”。

前四类经常叠加：主线程慢会推高 buffer 堆积，SF 慢会反过来让应用 dequeue 等待；另外两类则从外部改变预算。定位时要找最早偏离预期的那个环节，而不是最显眼的那个长条。

## 9. 怎么量：从一条 trace 到结论

### 9.1 先明确要回答的问题

“卡不卡”和“为什么卡”是两个问题，用的工具不一样。看整体流畅度，用帧率、jank 比例、帧时长分布；定位具体原因，用 FrameTimeline 和 Perfetto；做回归，用 Macrobenchmark。把不同工具的数字混在一起比较，是最常见的测量错误。

### 9.2 Perfetto：把整条链路放进一条时间轴

Perfetto 是 Android 上抓取和分析 trace 的通用工具。设备端有 `perfetto` 和 `traced` 服务，开发者选项里的“系统跟踪”是它的图形入口，网页端 `ui.perfetto.dev` 既能录制也能分析。零售机的用户构建也能抓系统级 trace，不需要 root；需要 root 的是 Winscope 的 SurfaceFlinger 图层类 trace。user 构建上还有另一层限制：部分内核与厂商私有 ftrace 事件在白名单之外，抓不到，这跟 root 不是同一件事。

抓图形问题常用这些 category：`gfx`（SurfaceFlinger、BufferQueue、EGL、HWC 交互）、`view`（Choreographer、measure、layout、draw）、`wm`（窗口管理）、`input`（输入分发）、`sched`（调度，看线程有没有跑在 CPU 上）、`freq`（频率）、`binder_driver`（跨进程调用）、`dalvik`（GC、JIT）。游戏性能场景官方推荐一套更大的集合，抓 UI 流畅度可以在此基础上删掉无关项。

FrameTimeline 是一个独立的 data source，不属于 atrace category，要显式打开：

```text
data_sources { config { name: "android.surfaceflinger.frametimeline" } }
```

只开 `gfx` 和 `view` 的话，trace 里不会有 Expected/Actual 两条轨，也就看不到“责任归因”。

### 9.3 FrameTimeline：谁该为这一帧负责

FrameTimeline 把每一帧拆成两部分：Expected 是系统给这一帧的时间预算，Actual 是它实际发生的时间。应用侧的 Expected 起点是 Choreographer 回调被安排运行的时间，Actual 的终点是应用完成并交给 SurfaceFlinger 的时间；SurfaceFlinger 侧另有一套 Expected/Actual，覆盖从主线程提交到上屏。

判定 jank 的基准是 present 时间是否偏离预测，不看掉了几个 vsync：偏差在 2 毫秒内算准时，deadline 的阈值是 0 毫秒。Android 15 的 `JankType` 是一个位标志，同一帧可以同时有多个原因：

- `AppDeadlineMissed`：应用或它的 GPU 在这一帧上超时；
- `SurfaceFlingerCpuDeadlineMissed`：SF 主线程超时；
- `SurfaceFlingerGpuDeadlineMissed`：SF 的 GPU 合成超时；
- `DisplayHAL`：问题发生在 SF 之下，即 Composer/DisplayHAL 这一层；
- `PredictionError`：vsync 预测偏离真实硬件 vsync 超过阈值；
- `SurfaceFlingerScheduling`：SF 被调度到了不合适的时间；
- `BufferStuffing` / `SurfaceFlingerStuffing`：上一帧变长导致后续帧顺延；
- `Dropped`：有更新的帧就绪，这一帧被丢弃；
- `Unknown`。

Android 15 还加了 `JankSeverityType`，用 Partial/Full 区分“错过 deadline 的距离小于一个帧周期”和“大于等于一个帧周期”。这些字段在 Perfetto 的 Frame Timeline 面板里能看到，也能通过同一帧的 token 关联到 UI 和 RenderThread 的 slice。

区别在于：FrameTimeline 说的 jank 是“present 偏离预测”，和用户感知到卡顿不是一回事。`PredictionError` 这类瞬时偏差经常没人感知到；反过来，buffer 堆积时帧率可以非常平滑，用户却觉得画面“黏”。所以不能只看 jank 百分比。

![一条 trace 里的五条轨](/images/android-display-render-flow/08-trace-tracks.webp)

定位时先用 FrameTimeline 找到出问题的帧，再用同一个 vsyncId 对齐五条轨；图里是按同一帧对齐的示意。

### 9.4 命令行：三条快速通道

不想每次都抓 trace 的时候，命令行工具更快：

- `adb shell dumpsys gfxinfo <pkg>`：应用侧的帧统计，包含总帧数、jank 比例、分位数耗时（p50 / p90 等）和各类 jank 计数。注意它的“Janky frames”是进程内按 `GpuCompleted >= FrameDeadline` 判的（还带 triple-buffer 修正），不包含 SurfaceFlinger 的责任。
- `adb shell dumpsys gfxinfo <pkg> framestats`：最近约 120 帧的逐帧里程碑，23 列，从 IntendedVsync、FrameDeadline 到 DequeueBufferDuration、GpuCompleted、DisplayPresentTime。它和 `FrameMetrics` 的监听器同源，适合看单帧的详细分解。
- `adb shell dumpsys SurfaceFlinger --latency <layer>`：每行三个时间戳，desiredPresentTime、actualPresentTime、frameReadyTime，最多约 127 行。第一行是当前 vsync period。它能直接回答“这一帧是不是晚于期望上屏、应用是不是没准备好”，但需要先用 `--list` 找到正确的 layer 名。

想看合成方式，还有 `dumpsys SurfaceFlinger --hwclayers`；想看 SF 自己的统计，有 `--timestats`；想看 SF 侧 FrameTimeline，有 `--frametimeline`。

### 9.5 应用内与回归测试

需要在线上持续观测，可以用 `Window.addOnFrameMetricsAvailableListener()` 拿每一帧的阶段耗时，包括输入、动画、measure/layout、draw、sync、GPU、deadline 等。它适合埋点，但只有本进程的数据，看不到 SurfaceFlinger。

JankStats 是 AndroidX 的封装，回调里给出 `isJank`、帧时长和当时的界面状态。它的判定是启发式的，默认按刷新率的两倍作为阈值，不同应用配置不同就无法横向比较。

Macrobenchmark 的 `FrameTimingMetric` 给出 `frameDurationCpuMs` 和 `frameOverrunMs` 的分布，适合做可重复的回归测试。它要求被测应用接近 release（非 debuggable、最好开启 R8 混淆，并声明 `profileable`），模拟器上不适用（官方提供了跳过参数）。`frameOverrunMs` 只在 Android 12 及以上可用。

Baseline Profile 对渲染也有帮助，官方的 Android Calendar 案例里报告了约 50% 的慢帧减少。它的机制是让 ART 提前编译热路径代码，减少解释执行和 JIT，对“每帧有大量 Java 代码”的界面更有效；它不改变 GPU、合成和显示的成本。

### 9.6 测量的口径不能互换

把四种工具的口径列在一起，比背结论有用：

表：四种测量口径的覆盖范围

| 工具 | 覆盖范围 | 主要盲区 |
|---|---|---|
| FrameTimeline | App + SF + DisplayHAL 的 present 级时间线 | 只覆盖带 token 的帧；SurfaceView 的覆盖情况未核，文档口径可能已过时 |
| gfxinfo | 应用进程内的帧统计与逐帧里程碑 | 不含 SF 责任；只统计本进程提交的帧 |
| FrameMetrics / JankStats | 应用单 Window 的阶段耗时与启发式 jank | 无根因归因；阈值可调，数字不可横比 |
| Macrobenchmark | 脚本化场景的端到端帧时长分布 | 场景有限；依赖设备与环境 |

### 9.7 测量本身的坑

- **debug 包**：带调试信息、解释执行的代码更多，帧时长不可与 release 比较。做基准要用接近 release 的构建。
- **模拟器**：GPU 与调度和真机差异大，官方都提供了跳过模拟器的参数。
- **温度与频率**：长时间压测后 SoC 降频，整条曲线会抬升；要记录测试时的温度与电量状态。
- **刷新率**：60Hz 和 120Hz 的帧预算不同（16.7 毫秒 / 8.3 毫秒），VRR 下滑动和静止的帧预算也不同；不标刷新率的帧时长没有意义。
- **trace 开销**：ATrace 打点本身有开销，密集埋点会改变被测程序；抓 trace 时要接受这一点，不要把绝对数字当成产品指标。
- **采样窗口**：`gfxinfo` 的汇总从上次 reset 累计，`framestats` 只保留最近约 120 帧；不 reset 就混入旧数据。
- **覆盖范围**：“trace 里没有掉帧”不等于“不卡”。FrameTimeline 有覆盖盲区，用户的感知还包括输入延迟、帧率变化和内容本身。

## 10. 怎么改：按流水线分段

### 10.1 先定位，再动手

优化手段没有绝对的好坏，只有“改在哪一级”和“代价落在哪里”。一个通用的顺序是：先用上一章的工具确认断点，再在对应的一级里选手段，最后用同样的场景复测。跳过定位直接套“优化清单”，最常见的结局是把成本从一级挪到另一级，数字好看了一点，体验没变。

![优化地图：每一级各有哪些杠杆](/images/android-display-render-flow/09-optimization-map.webp)

五段流水线各列了常见手段与代价；收益数字没有公开依据，改哪一段、值不值得，要在目标机型上用上一章的工具量。

### 10.2 应用主线程：减少每帧要做的事

主线程的时间主要花在 measure、layout 和 draw 录制上，优化也在这三处。布局每多一层就多一次 measure/layout，代价是牺牲可读性和复用结构，所以“扁平化”不是无条件的：只有当这一层确实带来了重复测量或额外的绘制时，压平才划算。`requestLayout()` 会向上传播、触发整棵子树重新测量，能通过改绘制属性解决的，不要改成改布局；不带参数的 `invalidate()` 会把整个窗口的 damage 标脏，触发整窗重绘，缩小它的范围等于减少这一帧要处理的节点。

`onDraw()` 里的分配会被放大：每帧创建对象会推高 GC 频率，GC 停顿会直接变成 jank。主线程上的文件、数据库、跨进程调用也应该挪走；锁竞争同样会拖长 doFrame。Compose 应用还要关注稳定性与 key 复用：不稳定的参数会引发不必要的重组，Lazy 列表缺少 key 会导致 item 重建。

### 10.3 RenderThread 与 GPU：减少每帧的像素工作量

GPU 侧最直接的收益来自减少过度绘制：删掉被完全遮住的背景、减少全屏半透明叠加，等于少画几遍同样的像素。纹理是另一个高发点：Bitmap 的解码、缩放、上传都应有缓存策略，首帧和图片切换最容易出问题。再往后是额外通道：模糊、阴影、圆角和 `RenderEffect` 通常意味着额外的离屏 pass，官方文档也明确提示模糊的 GPU 成本，低端设备可能直接掉帧；能静态化就别每帧重算。`LAYER_TYPE_HARDWARE` 可以复用渲染结果，但每一层都占显存，内容频繁变化时反而更慢。

shader 预热也属于这一类：首次使用某个效果时的编译成本无法完全消除，框架侧有磁盘缓存，应用侧能做的是避免在首帧引入新效果。

### 10.4 Buffer 与调度：让队列别堵

普通窗口上，应用不能直接设置 buffer 数量，能做的只是减少每帧耗时、避免在低端机上追求过高的帧率，从而减少堆积。需要独立 surface 的内容（视频、相机预览、游戏画面）优先用 `SurfaceView`，避免 `TextureView` 多一次拷贝；代价是层级、裁剪和动画受限。

`dequeueBuffer` 的等待时间是更直接的信号：它在变长，说明下游没释放，先查 SurfaceFlinger 和显示，而不是继续优化应用绘制。

### 10.5 合成与显示：减少图层和效果，表达帧率意图

合成侧的成本主要来自图层数量和效果。能合并的 surface 尽量合并，别让每个小控件都成为一个窗口；全屏模糊、大面积圆角和频繁的图层特效会把合成从 device 推到 client，成本落在 SurfaceFlinger 的 GPU 上；背景尽量不透明，不透明的背景能减少混合，也能让 HWC 更容易做直出。

显示侧能做的只有表达意图：用 `setFrameRate()` 或 `preferredRefreshRate` 告诉系统你想要什么帧率，但不要指望它一定生效，最终由系统投票和 HWC 能力决定。ADPF 的 hint 用于调整 CPU 算力，不是刷新率开关；它适合告诉系统“这个线程组每帧需要多少时间”。

### 10.6 改完怎么确认

同一场景、同一设备、同一构建类型，改前改后各测一轮：帧时长的 p50/p90、FrameTimeline 的 jank 类型分布、`gfxinfo` 的逐帧里程碑。如果 jank 从 `AppDeadlineMissed` 变成了 `SurfaceFlingerGpuDeadlineMissed`，说明成本只是被挪到了下一级，并没有消失。回归测试要固定场景与操作路径，否则测到的差异可能只是随机波动。

收益因机型而异：同一个手段在旗舰机上是优化，在低端机上可能反向；官方公开的量化案例很少，大多数“能提升多少”的说法都缺少可复现的依据。先量再改。没有基线，任何“优化”都可能只是把成本挪到下一级。

## 11. 尾声：回到那半秒

回到开头那条日志。`Skipped 34 frames` 说的是：主线程在某个时刻迟到了 34 个 vsync 周期，等它回到 Choreographer 时，这一拍的 vsync 已经过去很久，系统只能把帧时间重新对齐，继续往后走。屏幕在这半秒里没有停，它照常刷新，只是每次刷到的都是同一张旧画面。

把这条日志拆开，能一路追到应用主线程、RenderThread、SurfaceFlinger、HWC 和显示控制器。每一级都有自己的工作、自己的 deadline 和自己的故障形态。理解这条链路，最大的用处是知道“卡”这个字可以拆成哪几段，以及每一段该用什么工具去看。

Android 的图形栈这些年一直在变：Project Butter 引进了 vsync 和 Choreographer，Android 5.0 把 RenderThread 从主线程拆出去，Android 11/12 用 BLAST 重构了 buffer 和事务的交付，Android 15 引入 ARR 和 FrameTimeline 的新字段。但三级流水线、buffer 交接、vsync 对齐这几个基本结构没有变。新的 API 大多是在同一套结构上加更多的观测点，让“谁迟到了”更容易回答，而不是换一条链路。

16.7 毫秒是 60Hz 的帧间隔，不是应用可用的全部预算；一帧从应用开始画到上屏，要跨过两到三个 vsync；应用能控制的是自己进程里的那一段，加上对系统表达偏好；决定体验的，是这条链路上每一级能不能按时交出自己的那部分工作。

## 附：版本速查

表：Android 图形栈的关键变化

| 能力 / 变化 | 起始版本 | 说明 |
|---|---|---|
| Choreographer 与 vsync 分发 | Android 4.1（API 16） | Project Butter 引入渲染节拍，应用与 SurfaceFlinger 开始在 vsync 上工作 |
| RenderThread | Android 5.0（API 21） | 光栅化与 GPU 提交从 UI 线程移到独立的 RenderThread |
| `FrameMetrics` 逐帧指标 | Android 7.0（API 24） | 应用可以在 `Window` 上监听每帧的阶段耗时 |
| `SurfaceControl` 公开 API | Android 10（API 29） | 应用可以直接操作 surface 与 transaction |
| `Surface.setFrameRate` | Android 11（API 30）两参；Android 12（API 31）三参 | 向系统表达帧率意图，不保证生效 |
| BLAST | Android 11（API 30）引入并用于窗口事务；Android 12（API 31）起扩展到 SurfaceControl / SurfaceView 的通用通路 | buffer 与元数据原子提交；`queueBuffer` 之后由 BLASTBufferQueue 组装事务提交 |
| `RenderEffect` / 窗口模糊 | Android 12（API 31） | 离屏渲染效果，官方明确提示 GPU 成本 |
| FrameTimeline | Android 12（API 31） | Expected/Actual 时间线与 jank 归因，Perfetto 独立数据源 |
| `FrameMetrics` 的 `GPU_DURATION` / `DEADLINE` | Android 12（API 31） | 应用侧可以拿到 GPU 时长和系统给出的 deadline |
| ADPF `PerformanceHintManager` | Android 12（API 31） | 向系统上报目标与实际工作时长，影响 CPU 调度与频率 |
| `Choreographer.postVsyncCallback` / `FrameData` | Android 13（API 33） | 应用可以拿到多条 frame timeline，按延迟目标选择 |
| HWC AIDL（composer3 v1） | Android 13（API 33） | HIDL composer 2.1 ~ 2.4 逐步废弃 |
| `View.setRequestedFrameRate` | Android 15（API 35） | View 级别的帧率偏好，重绘时生效 |
| ARR（自适应刷新率）HAL 面 | Android 15（API 35） | `VrrConfig`、`notifyExpectedPresent`；display vsync 与刷新率解耦 |
| `JankType.Dropped` 与 `JankSeverityType` | Android 15（API 35） | 丢弃帧与 jank 严重度的区分 |
| ARR 应用侧查询 / 建议 API | Android 16（API 36，部分受 flag 控制） | `Display.hasArrSupport()`、`getSuggestedFrameRate()`、`Surface.FrameRateParams` 等 |
| `FrameMetrics` 的 `FRAME_TIMELINE_VSYNC_ID` | Android 16（API 36） | 应用侧帧与 FrameTimeline token 关联 |

## 参考资料

**AOSP 源码（android-15.0.0_r1）**

- [`Choreographer.java`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-15.0.0_r1/core/java/android/view/Choreographer.java)：vsync 分发、五类回调、jitter 与 frame 时间重定。
- [`ViewRootImpl.java`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-15.0.0_r1/core/java/android/view/ViewRootImpl.java)：scheduleTraversals、performTraversals、performDraw 与 renderer 交接。
- [`ThreadedRenderer.java`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-15.0.0_r1/core/java/android/view/ThreadedRenderer.java)：updateRootDisplayList 与 syncAndDrawFrame。
- [`View.java`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-15.0.0_r1/core/java/android/view/View.java)：updateDisplayListIfDirty、RecordingCanvas、layer 类型。
- [`HardwareRenderer.java`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-15.0.0_r1/graphics/java/android/graphics/HardwareRenderer.java)：syncAndDrawFrame 的 JNI 入口与同步结果。
- [`FrameMetrics.java`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-15.0.0_r1/core/java/android/view/FrameMetrics.java)：逐帧指标常量与 API 版本。
- [`FrameInfo.java`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-15.0.0_r1/graphics/java/android/graphics/FrameInfo.java)：UI 线程与 native 共用的帧时间戳槽位。
- [`DrawFrameTask.cpp`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-15.0.0_r1/libs/hwui/renderthread/DrawFrameTask.cpp)：postAndWait、syncFrameState、unblockUiThread 与 draw。
- [`CanvasContext.cpp`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-15.0.0_r1/libs/hwui/renderthread/CanvasContext.cpp)：Drawing、swapBuffers 与帧时间戳。
- [`JankTracker.cpp`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-15.0.0_r1/libs/hwui/JankTracker.cpp)：gfxinfo 的 jank 判定与分类阈值。
- [`BLASTBufferQueue.cpp`](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-15.0.0_r1/libs/gui/BLASTBufferQueue.cpp)：onFrameAvailable、事务组装与提交。
- [`BufferQueueProducer.cpp`](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-15.0.0_r1/libs/gui/BufferQueueProducer.cpp)：dequeueBuffer、queueBuffer 与 fence。
- [`SurfaceFlinger.cpp`](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-15.0.0_r1/services/surfaceflinger/SurfaceFlinger.cpp)：commitTransactions、updateLayerSnapshots、composite 与 present。
- [`ICompositor.h`](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-15.0.0_r1/services/surfaceflinger/Scheduler/include/scheduler/interface/ICompositor.h)：commit 与 composite 的接口划分。
- [`HWComposer.cpp`](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-15.0.0_r1/services/surfaceflinger/DisplayHardware/HWComposer.cpp)：validate、present 与 release fence。
- [`FrameTimeline.cpp`](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-15.0.0_r1/services/surfaceflinger/FrameTimeline/FrameTimeline.cpp)：SurfaceFrame / DisplayFrame 与 jank 判定。
- [`JankInfo.h`](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-15.0.0_r1/libs/gui/include/gui/JankInfo.h)：JankType 与 JankSeverityType 枚举。
- [`Composition.aidl`](https://android.googlesource.com/platform/hardware/interfaces/+/refs/tags/android-15.0.0_r1/graphics/composer/aidl/android/hardware/graphics/composer3/Composition.aidl)：device / client 等合成类型。
- [`DisplayConfiguration.aidl`](https://android.googlesource.com/platform/hardware/interfaces/+/refs/tags/android-15.0.0_r1/graphics/composer/aidl/android/hardware/graphics/composer3/DisplayConfiguration.aidl)：config、vsyncPeriod 与 present fence 的约束。

**官方文档与工具**

- [Perfetto：FrameTimeline 数据源](https://perfetto.dev/docs/data-sources/frametimeline)：Expected/Actual 的定义、jank 类型与轨道读法。
- [Perfetto：Android 系统跟踪](https://perfetto.dev/docs/learning-more/android)：设备端抓取、命令行与类别。
- [Android 官方：VSync](https://source.android.com/docs/core/graphics/implement-vsync)：显示流水线、vsync 偏移与两帧延迟的口径。
- [Android 官方：Hardware Composer HAL](https://source.android.com/docs/core/graphics/hwc)：HWC 的职责与 layer 协商。
- [Android 官方：AIDL for HWC](https://source.android.com/docs/core/graphics/aidl-hwc)：composer3 的版本与迁移。
- [Android 官方：Layers and displays](https://source.android.com/docs/core/graphics/layers-displays)：多显示、虚拟屏与合成。
- [Android 官方：Adaptive refresh rate](https://source.android.com/docs/core/graphics/arr)：ARR 与 `VrrConfig`。
- [Android 官方：窗口模糊](https://source.android.com/docs/core/display/window-blurs)：模糊的 GPU 成本提示。
- [Android 官方：FrameMetrics](https://developer.android.com/reference/android/view/FrameMetrics)：逐帧指标常量。
- [Android 官方：JankStats](https://developer.android.com/topic/performance/jankstats)：启发式 jank 统计。
- [Android 官方：Macrobenchmark 指标](https://developer.android.com/topic/performance/benchmarking/macrobenchmark-metrics)：`frameDurationCpuMs` 与 `frameOverrunMs`。
- [Android 官方：减少过度绘制](https://developer.android.com/topic/performance/rendering/overdraw)：过度绘制的定位方法。
- [Android 官方：硬件加速](https://developer.android.com/develop/ui/views/graphics/hardware-accel)：layer 类型与硬件加速的边界。
- [Android 官方：帧率指南](https://developer.android.com/media/optimize/performance/frame-rate)：`setFrameRate` 与内容帧率匹配。
- [Android 官方：dumpsys](https://developer.android.com/tools/dumpsys)：gfxinfo 等命令的入口。
