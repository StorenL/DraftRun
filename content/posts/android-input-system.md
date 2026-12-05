---
title: 从指尖到 onTouchEvent：Android 输入系统
dek: 触摸事件经过的五段路
excerpt: 点了「提交订单」按钮几乎没反应，再点一下页面才滑出来。这一下点击在系统里要走过内核 evdev、InputReader、InputDispatcher、应用的主线程队列，最后才到 onTouchEvent。文中逐段拆开，并指出每一段能卡多久。
date: 2026-12-06
time: 01:28
minutes: 40
tag: Android
hot: true
note: 文中数值除标注来源外均为量级示意；类名与常量以 Android 15/16 的 AOSP 为准，厂商定制版本可能不同。
---
![封面：从指尖到 onTouchEvent](/images/android-input-system/00-cover.webp)

早上八点四十，地铁十号线。他在外卖应用的下单页上点了一下“提交订单”，按钮几乎没有变化；又点了一下，订单页才滑出来。他不确定是自己没点准，还是手机卡了。

如果他此刻连着 adb，`dumpsys input` 里可能有一行更直接的话：

```text
Input Dispatcher State:
  ...
  OutboundQueue: 1
  WaitQueue: <empty>
```

`OutboundQueue` 里躺着一条已经发给应用、但应用还没回“处理完了”的事件。或者换一种运气，日志里会出现：

```text
InputDispatcher: Dropped event because it is stale.
```

两条线索指向同一件事：一次触摸在系统里走了很长一段路，其中某一段堵住了。这段路横跨内核、`system_server`、应用进程和显示子系统，中间有一次 socket 往返、一次 vsync 等待和若干次状态判断。

输入系统被讲过很多遍，但多数讲法停在“事件从 `InputReader` 到 `InputDispatcher`，再到 App”这一句。这句话没错，它把四个执行体、四条队列、一次同步协议和一次显示刷新压缩成了一个箭头。压缩之后，“跟手不跟手”就成了玄学，你只能凭感觉说“这个按钮有点肉”。

下面按一次真实触摸的顺序走一遍，把每个交接点落到具体的类、结构体、日志和 trace slice 上。版本差异会标出来；没有特别说明时，以 Android 15/16 的 AOSP 为准。文中的毫秒数除特别说明外都是量级示意，不是任何一台设备上的承诺值。

## 1. 先把“一次触摸”拆开

用户在屏幕按下去的那一刻，发生的事情可以分成四个世界：

**物理世界**。手指接近玻璃，电容变化，触摸屏的 IC 按自己的扫描节拍采样，固件把电容矩阵解算成坐标、压力、接触面积，通过 I2C 或 SPI 送到 SoC。

**内核世界**。驱动把固件给的坐标翻译成 Linux input 子系统的事件，写进 `/dev/input/eventN` 的环形缓冲。到这里为止，系统只知道“有一个接触点在 (x, y)”，不知道什么叫按钮、什么叫点击。

**系统世界**。`system_server` 里的 `InputReader` 把内核事件读出来，加工成 Android 的 `MotionEvent`；`InputDispatcher` 决定这一下该交给哪个窗口，把它塞进那个窗口专属的输入通道。

**应用世界**。应用主线程从通道里取出事件，经过 `ViewRootImpl` 的若干层处理，最终落到某个 `View` 的 `onTouchEvent`，然后开始绘制。绘制完的帧交给 `SurfaceFlinger` 合成，面板在下一次扫描时把它显示出来。

四个世界之间有三个硬边界：内核与用户态、`system_server` 与应用进程、应用与显示合成。每一个边界都不只是“函数调用”，而是一次调度、一次复制、一次等待。

![一次触摸穿过四个世界](/images/android-input-system/01-overview.webp)

> 图里把四个世界画成四条带子，①-⑥ 是六次交接。注意 `InputReader` 和 `InputDispatcher` 是同一个进程里的两个线程，中间隔着一条队列；应用侧的入口不在 `Application` 里，而在 `ViewRootImpl`。

### 三个时刻，三种“时间”

讨论输入延迟之前，得先说清楚你在算哪一段时间。这条链路上至少有三个不同的“时间”：

- **物理时刻**：手指真正接触玻璃的那一瞬。系统拿不到，只能近似。
- **内核时刻**：驱动提交 `input_event` 时打的 `CLOCK_MONOTONIC` 时间戳。它比物理时刻晚几十微秒到几百微秒，中间隔着中断延迟和总线传输。
- **Android 时刻**：`MotionEvent.getEventTime()` 返回的值，单位毫秒（`getEventTimeNanos()` 是纳秒），基准是 `SystemClock.uptimeMillis()`，也就是开机以来的单调时钟。它通常就是内核时刻换算过来的。
- **上屏时刻**：这一帧被面板扫描出去的时刻，只能靠 `FrameTimeline` 或高速相机间接得到。

这四个时刻之间任何一段都可以叫“延迟”，数值能差一个数量级。线上埋点如果用的是 `System.currentTimeMillis()`，那连时钟基准都不一样——它会被 NTP 调整，而 `uptimeMillis()` 不会。这一点后面还会提。

### 一条端到端延迟的预算

把一次触摸从玻璃到像素拆开，大致是这么几段：

| 阶段 | 量级 | 谁引入的 | 能不能优化 |
|---|---|---|---|
| 触摸采样 | 0–8.3 ms | 面板 IC 的扫描节拍 | 换高采样率面板；软件层无能为力 |
| 中断 → 驱动 → evdev | < 1 ms | 内核 | 一般不是瓶颈 |
| `InputReader` 唤醒与加工 | < 1 ms | inputflinger | 设备极多时有影响 |
| `InputClassifier`（有 HAL 时） | 0–1 ms | vendor HAL | 取决于厂商实现 |
| `InputDispatcher` 入队 → 发出 | < 0.5 ms | inputflinger | 队列堵塞时会被放大 |
| socket → 应用 `Looper` | < 0.5 ms | 内核 socket | 一般可忽略 |
| 等下一个 vsync | 0–8.3 ms | `Choreographer` | 优化不了；只能让处理更早开始 |
| 应用处理 + 绘制 | 2–16 ms | 你的代码 | 这是主要可优化段 |
| `SurfaceFlinger` 合成 | 8.3–16.7 ms | 系统 | 双缓冲跳帧时会翻倍 |
| 面板扫描上屏 | 5–10 ms | 硬件 | 不可控 |

加起来通常落在 40–70 ms 这个区间。也就是说，用户手指离开屏幕之后，画面还要过两三帧才真正变化。人眼对这段延迟不算敏感，但对**抖动**极其敏感：稳定 60ms 的延迟感觉像“有点重”，而平均 40ms、偶尔 120ms 的延迟感觉像“这手机有毛病”。

这就是为什么输入系统的文章不能只谈平均耗时。后面第 10 节会专门说这件事。

## 2. 玻璃下面：一个 24 字节的结构体

从内核开始，是因为这里决定了后面所有能拿到什么信息。

触摸屏的固件每完成一次扫描，就把当前所有接触点的状态报给驱动。驱动做两件事：把固件坐标换成屏幕坐标（有些驱动不做，留到上层做），然后调用 `input_report_abs()` 一类的接口，把值塞进 input 子系统的缓冲区。用户态从 `/dev/input/eventN` 读到的，就是一串 `input_event`：

```c
struct input_event {
    struct timeval time;   /* 时间戳 */
    __u16 type;            /* 事件类型 */
    __u16 code;            /* 事件码 */
    __s32 value;           /* 值 */
};
```

64 位系统上 `timeval` 占 16 字节，整个结构 24 字节；32 位系统上 16 字节。一条触摸从按下到抬起，会产生几十到几百个这样的结构体。

`type` 的取值决定这条事件是什么意思：`EV_KEY` 是按钮状态（触摸屏上主要是 `BTN_TOUCH`、`BTN_TOOL_FINGER`），`EV_ABS` 是绝对坐标和压力这类连续量，`EV_SYN` 是同步标记。`code` 具体是哪个轴或哪个键，`value` 是值。

关键在同步。**一次报点不是一条事件，而是一组**：驱动先把所有变化写进去，最后补一条 `EV_SYN` + `SYN_REPORT`。读到 `SYN_REPORT`，用户态才知道“这一批属于同一时刻”。这个约定是整个输入系统的地基——后面所有的“一个 `MotionEvent`”都对应内核里的一个 `SYN_REPORT` 帧。

### 多点触控怎么描述两只手指

Android 设备几乎都实现 Linux 多点触控协议 B。协议 B 的核心是“槽位”：

```text
EV_ABS  ABS_MT_SLOT         00000000      ← 选中 0 号槽
EV_ABS  ABS_MT_TRACKING_ID  0000002f      ← 这个槽被 0x2f 号手指占用
EV_ABS  ABS_MT_POSITION_X   000003a1
EV_ABS  ABS_MT_POSITION_Y   0000064c
EV_ABS  ABS_MT_PRESSURE     0000003c
EV_ABS  ABS_MT_SLOT         00000001      ← 切到 1 号槽
EV_ABS  ABS_MT_TRACKING_ID  00000030
...
EV_SYN  SYN_REPORT          00000000      ← 这一帧结束
```

`ABS_MT_TRACKING_ID` 是这个接触点的身份。值为 `-1` 表示这个槽空了，手指抬起。槽位号可以复用，`tracking id` 才是身份——这也是为什么应用层能跟踪“同一根手指从按下到抬起”，即使中途槽位换过。

用 `getevent -lt` 能直接看到这些：

```text
/dev/input/event3: EV_ABS       ABS_MT_SLOT          00000000
/dev/input/event3: EV_ABS       ABS_MT_TRACKING_ID   0000002f
/dev/input/event3: EV_ABS       ABS_MT_POSITION_X    000003a1
/dev/input/event3: EV_ABS       ABS_MT_POSITION_Y    0000064c
/dev/input/event3: EV_SYN       SYN_REPORT           00000000
```

注意 `POSITION_X` 的值是 `0x3a1`，也就是 929。这不是像素。触摸屏报的是自己面板的原始坐标范围，常见是 0–4095 或者 0–32767，具体由 `EVIOCGABS` 查出来。把它换算成屏幕像素是 `InputReader` 的活。

![内核层的一次报点](/images/android-input-system/02-evdev.webp)

> 图里把一次两指报点摊开：每一行是一条 `input_event`，`SYN_REPORT` 之前的所有事件属于同一帧。右下是同一批设备在两帧之间“谁进来了、谁走了”。原始坐标落在面板自己的量程里，不是像素。

### 内核不知道什么叫“点击”

这里值得停一下。内核层提供的是**状态**，不是**语义**。它知道“0 号槽有一个接触点，坐标 (929, 1612)，压力 60”，不知道“用户点了提交按钮”。甚至不知道“这是一个按下动作”——`BTN_TOUCH` 从 0 变 1 是按下，从 1 变 0 是抬起，判断这件事需要维护上一帧的状态。

这个分工贯穿整条链路：越往下，信息越原始、越通用；越往上，信息越具体、越接近用户意图。后面每一层做的事，本质上都是“给状态加上语义，然后决定交给谁”。

顺带说一句，触摸屏不是唯一的输入设备。键盘报 `EV_KEY` + `EV_MSC/SCANCODE`，鼠标报 `EV_REL`（相对位移），手柄报 `EV_ABS` + `EV_KEY`，旋钮报 `EV_REL`，手写笔额外报倾斜和压力。它们共用同一套接口，`InputReader` 靠设备能力和属性把它们分到不同的 mapper 里去。

## 3. InputReader：把物理动作翻译成 Android 的语言

`InputReader` 是 `system_server` 里的一个线程，名字就叫 `InputReader`。它的搭档是 `InputDispatcher` 线程，两者之间没有共享内部状态——AOSP 的 `InputManager.h` 在文件开头就写明了这一点。这个设计选择很关键：读设备和分发事件是两件不同节奏的事，硬绑在一起会让任何一边的阻塞传染到另一边。

`InputReader` 的主循环大致是三步：`EventHub::getEvents()` 收一批原始事件，`processEventsLocked()` 按设备分发给对应的 mapper，`mQueuedListener->flush()` 把攒好的通知交给下一级。

### EventHub：设备的入口

`EventHub` 负责“有哪些设备”和“从设备里读到了什么”。它用 `epoll` 监听所有打开的 `/dev/input/event*` 的 fd，用 `inotify` 监听 `/dev/input` 目录的增删，所以插拔键盘不需要重启系统。第一次见到某个设备时，它会读设备能力（`EVIOCGBIT`、`EVIOCGABS`、`EVIOCGPROP`）、读设备名、读物理位置，然后交给 `InputReader` 去创建对应的 `InputDevice`。

设备能力决定分类。`InputDeviceClass` 是一个位图：`INPUT_DEVICE_CLASS_TOUCH_MT` 表示多点触控屏，`KEYBOARD` 表示键盘，`CURSOR` 表示鼠标或触摸板，`JOYSTICK` 表示手柄，`ROTARY_ENCODER` 表示旋钮，`EXTERNAL_STYLUS` 表示外接笔。`dumpsys input` 里每个设备的 `Classes` 字段就是这串十六进制位图。

### Mapper：一家一个翻译官

不同设备的数据形状不一样，所以 `InputReader` 给每类设备配一个 mapper：

| 设备 | Mapper | 它把什么变成什么 |
|---|---|---|
| 多点触控屏 | `TouchInputMapper` / `MultiTouchInputMapper` | 槽位坐标 → 带 pointer id 的 `MotionEvent` |
| 触摸板 | `TouchpadInputMapper` | 相对/绝对混合数据 → 手势与指针移动 |
| 鼠标 | `CursorInputMapper` | `EV_REL` 位移 → 光标位置 + hover 事件 |
| 键盘 | `KeyboardInputMapper` | scan code → `KeyEvent`（含字符映射前的原始码） |
| 手柄 | `JoystickInputMapper` | 摇杆轴和按钮 → `MotionEvent` + `KeyEvent` |
| 旋钮 | `RotaryEncoderInputMapper` | 相对旋转 → 带 `SOURCE_ROTARY_ENCODER` 的滚动 |
| 开关/传感器 | `SwitchInputMapper` / `SensorInputMapper` | 盖子开合、翻转等 |
| 外接笔 | `ExternalStylusInputMapper` | 笔的附属数据 |

`TouchInputMapper` 是这里最复杂的一个，值得单独看。它内部维护两份状态：`mCurrentRawState` 存驱动给的原始点，`mCurrentCookedState` 存加工后可以直接塞进 `MotionEvent` 的点。中间的 `cookPointerData()` 做的是：套坐标变换、算压力归一化值、处理接触面积、剔除无效点、维护 pointer id 的映射关系。

坐标变换在哪配的？`configureSurface()`。它拿到这块屏的 `physicalFrame`（物理显示区域）、`mSurfaceWidth/Height`（逻辑尺寸）、`Orientation`（屏幕旋转角度）、以及 `XScale/YScale/XOffset/YOffset`（缩放与偏移），拼出一个从面板坐标到显示坐标的变换。这就是为什么同一块屏在旋转 90 度之后，触摸坐标会自动跟着转——不是应用算的，是 mapper 算的。

`dumpsys input` 里这一段能直接看到：

```text
Input Reader State:
  Device 3: goodix-ts
    Classes: 0x0000000e
    ...
    Touch Input Mapper:
      Parameters:
        DeviceType: touchScreen
        AssociatedDisplay: id=0, isExternal=false
        Orientation: 0
        XScale: 1.0, YScale: 1.0, XOffset: 0, YOffset: 0
      Raw Touch Axes:
        X: min=0, max=4095, fuzz=0, flat=0, resolution=42
      ...
      Current Raw State:
        Down: true, Covered: false, Distance: 0
        Pointer 0: id=0, x=929, y=1612, ...
      Current Cooked State:
        Down: true
        Pointer 0: id=0, x=214.5, y=372.0
```

`Raw State` 是面板量纲，`Cooked State` 是应用能拿到的值。排查“坐标偏了”的时候，先对比这两段的数值，就能判断问题出在驱动、mapper 的变换参数，还是应用自己的坐标系。

![InputReader 内部的三个环节](/images/android-input-system/03-reader.webp)

> 图里是 `InputReader` 的内部结构：`EventHub` 读设备，第二列是设备类型到 mapper 的对应关系，第三列是 `TouchInputMapper` 内部 raw 到 cooked 的加工，最后两列是投递与队列。

![Raw 到 Cooked 的加工](/images/android-input-system/04-cooked.webp)

> 同一条数据在四个阶段的形态：面板量纲、显示像素、带身份的指针、应用拿到的 `MotionEvent`。注意 `getRawX()` 和 `getX()` 的分野在第一道之后就出现了；下面两张小图是同一个点在两个坐标系里的位置。

### Notifier：从 Reader 到 Dispatcher

加工完之后，`InputReader` 不直接调用 `InputDispatcher`。中间隔着一个 `Notifier` 和一个队列，`NotifyMotionArgs`、`NotifyKeyArgs` 这类结构描述“发生了什么”，入队后由 `InputDispatcher` 自己去取。这个队列就是 `dumpsys input` 里的 `InboundQueue`。

Android 9 前后，这条链上还插了一级 `InputClassifier`。它的作用是调用 classifier HAL，把 `MotionEvent` 打上 `MotionClassification`（比如“这是一个手势，不是滚动”），供后续的触摸处理使用。HAL 调用意味着一次跨进程往返，通常不到一毫秒，但确实是多出来的一段。有些设备没有这个 HAL，这一段就是空的。

从那以后，流向变成 `InputReader → InputClassifier → InputDispatcher`。这个改动本身不影响“事件多快到应用”，但它说明了一件事：系统在这个位置给自己留了插槽，未来所有“需要看一眼前面还没决定去向的事件”的逻辑，都会长在这里。

## 4. 重采样：让手指和屏幕落在同一节拍上

到这里有个容易被忽略的错位：**触摸采样和屏幕刷新不同源**。

一块 120Hz 的屏幕每 8.3ms 刷新一次，一块 120Hz 的触摸屏每 8.3ms 采样一次。两个 8.3ms 看起来一样，但它们由两个独立的晶振驱动，相位差是随机的，而且会缓慢漂移。结果就是：每一帧拿到的是“帧时刻之前最后一个采样点”，而这个点离帧时刻有多远，每帧都不一样。有时候它刚过边界，几乎正好落在帧时刻上；有时候它比帧时刻早了将近一个采样周期。于是同样匀速的一划，在画面上变成了时长时短的一串台阶。

如果直接把采样点按到达顺序塞给应用，画面上会出现一种很典型的现象：手指匀速划过屏幕，内容却一会儿走得快、一会儿走得慢，俗称“忽快忽慢”或者“有顿挫感”。这不是丢帧，是采样点和帧没对齐。

`TouchInputMapper` 里的重采样就是修这个的。它有开关 `mResampleTouch`，核心函数是 `resampleTouchState(sampleTime, event, next)`：给定当前帧的时间、当前采样点和下一个采样点，在时间轴上插值，算出“如果在这一帧的时刻采样，坐标应该是多少”。如果是最后一帧，没有下一个采样点，就外推。

外推有风险。手指突然转向时，按原来的方向外推出去的点会落在错误的弧线上，画面上就是“甩尾”或者“过冲”。所以预测窗口必须很短，短到“最多只错一点”。

![采样与帧的相位](/images/android-input-system/05-resample.webp)

> 实线是手指的真实轨迹，空心圈是触摸采样点，虚线是 vsync。橙色阶梯是不重采样的结果：每帧都用“帧时刻之前最后一个采样”，于是台阶宽度每帧都在变。绿色圆点是把采样插值到帧时刻之后的结果，它们落回真实轨迹上。注意重采样是“挪位置”，不是“让事件更早到”。

关掉重采样会怎样？AOSP 有一个提交专门修过这个问题：关闭重采样时，同一帧内可能消费到时间戳晚于帧时间的触摸点，提交信息说这“破坏了一些保证”。也就是说，重采样的作用不只是让动画更平滑：它还在维护一个时间上的一致性约定——每一帧处理的所有输入，都属于这一帧之前。

顺带提一句刷新率。很多设备在检测到触摸时会临时把刷新率拉到最高，触摸结束后过一段时间再降回去。SurfaceFlinger 有个 `ro.surface_flinger.set_touch_timer_ms` 的属性控制这个计时器：设成大于 0，触摸后的一段时间内强制使用默认（通常是最高）刷新率。这个机制跟“延迟”有关，也跟“功耗”有关，是手机厂在两者之间反复调的一个参数。

## 5. InputDispatcher：这一下该给谁

`InputReader` 交出的是“系统里发生了一次触摸”，`InputDispatcher` 要回答的是“这次触摸属于谁”。

它的信息来源是 `WindowManagerService`。每当窗口的层级、位置、可见性、可触摸区域发生变化，WMS 都会调 `setInputWindows()` 把最新的窗口列表推给 `InputManagerService`，每个窗口对应一个 `InputWindowInfo`，里面带着：

- `touchableRegion`：可触摸区域，一个 `Region`；
- `flags`：`FLAG_NOT_TOUCHABLE`、`FLAG_NOT_TOUCH_MODAL`、`FLAG_SLIPPERY`、`FLAG_WINDOW_IS_OBSCURED` 之类；
- `dispatchingTimeout`：这个窗口的分发超时；
- `inputChannel`：这个窗口的输入通道。

**命中判定用的是 `touchableRegion`，不是窗口矩形。** 这是很多“点击穿透”和“点不到”问题的根源。一个全屏的悬浮窗如果把 `touchableRegion` 设成空，它就完全不接收触摸；一个圆形的浮动按钮，它的可触摸区域可以是圆的；一个圆角的对话框，四个角可能落在窗口矩形里但不属于可触摸区域。`dumpsys input` 里会直接打印这块区域：

```text
  Input Dispatcher State:
    ...
    Window #12: Window{9f3c1a2 u0 com.example/com.example.MainActivity}
      touchableRegion=[0,0][1080,2340]
      ...
```

### 找窗口：从最上层往下

指针事件的入口是 `findTouchedWindowTargetsLocked()`。它从窗口栈顶往下走，跳过不可触摸的窗口，找到第一个包含这个坐标的 `touchableRegion`。

这里有几种特殊情况需要处理：

- **`FLAG_NOT_TOUCH_MODAL`**：窗口只在自己区域内接收触摸，区域外的事件要透给下面的窗口。对话框、弹窗通常带这个标志。
- **`FLAG_SLIPPERY`**：这个窗口上的触摸可以“滑出去”，交给下面的窗口继续处理，而不是一直由它独占。
- **多窗口**：分屏、画中画、悬浮窗同时存在时，一次手势可能落在不同窗口上，`TouchState` 要分别维护。

`TouchState` 是分发器的核心状态：一个 DOWN 事件建立了它，记录了这次手势涉及哪些窗口、哪些 pointer id、各自的 target flag。之后的 MOVE 和 UP 都沿用这份状态——**不会每次都重新做命中判定**。这也是为什么手指按住之后滑出窗口边界，事件仍然发给原来的窗口；除非那个窗口是 slippery 的，或者系统主动做了转移。

滑出和滑入是用两个标志表达的：`FLAG_DISPATCH_AS_SLIPPERY_EXIT` 和 `FLAG_DISPATCH_AS_SLIPPERY_ENTER`。日志里偶尔能看到 `Touch is slipping out of window ... into window ...`，说的就是这件事。对应用来说，滑出意味着你可能收到 `ACTION_CANCEL`，也可能什么都不收到。

### 四条队列

分发器内部有四条队列，`dumpsys input` 里都能看到：

| 队列 | 含义 | 卡在这里说明什么 |
|---|---|---|
| `InboundQueue` | 从 `InputReader` 进来、还没决定去向的事件 | 分发器自己忙不过来 |
| `RecentQueue` | 最近分发过的事件（用于调试和丢弃判断） | 不是积压，是历史 |
| `OutboundQueue` | 已经发出去、还没收到 finish 的事件 | 应用没处理完，或通道堵了 |
| `WaitQueue` | 在等目标窗口就绪的事件 | 窗口还没准备好接事件 |

看 `dumpsys input` 的时候，`OutboundQueue` 和 `WaitQueue` 是最有价值的两行。它们从空变成非空，通常意味着应用主线程或者窗口系统出了状况。

### 超时：ANR 的用户可见形态

应用收到事件之后，必须回一个“我处理完了”的信号。分发器发出去之后就开始计时，超过阈值还没收到，就触发“输入分发超时”，也就是最常见的 ANR 类型之一。

老代码里这个阈值是一个全局常量 `DEFAULT_INPUT_DISPATCHING_TIMEOUT`，5 秒。现代版本改成从窗口的 `dispatchingTimeout` 取，默认值仍然是 5 秒。ANR 报告里那句很长的原文来自这里：

```text
Input dispatching timed out (Waiting to send key event because the focused window
has not finished processing all of the input events that were previously
delivered to it. Outbound queue length: 1. Wait queue length: 1.)
```

读这句话的时候注意两点。第一，它说的是“之前发出去的事件还没处理完”，所以真正卡住的是更早的那一条，不是当前这一条。第二，`Outbound queue length` 和 `Wait queue length` 给出的是堵塞的规模，能反推出应用当时积压了多少。

除了超时，分发器还会主动丢事件。现代版本里有一个 `STALE_EVENT_TIMEOUT`，值是 1 秒（老代码里是 10 秒），超过这个时间的事件即使送到应用也已经没有意义——用户的手指早就移开了，再画一个迟到的光标只会让画面更乱。丢弃时会带上原因，`dumpsys input` 和日志里能看到：

- `DROP_REASON_STALE`：事件太旧。
- `DROP_REASON_BLOCKED`：当前应用无响应，用户已经开始操作别的应用。
- `DROP_REASON_APP_SWITCH`：正在切换应用，旧应用的事件作废。
- `DROP_REASON_NO_FOCUSED_WINDOW`：没有焦点窗口可以接。

这些原因值得记住，因为它们把“事件丢了”这件事从玄学变成了可分类的现象。

![分发器的决策与队列](/images/android-input-system/06-dispatcher.webp)

> 左边是窗口栈与可触摸区域：三个触摸点落在三个不同的窗口上，虚线框是 `touchableRegion`，它比对话框本身略大。右上是四条队列，右下是三个容易忽略的标志和主动丢弃时的原因。

## 6. InputChannel：一段 socket 上的三段式协议

窗口和分发器之间不是 Binder 调用，而是一对 socket。

窗口创建时，`InputChannel::openInputChannelPair()` 会建一对 fd，用的是 `socketpair(AF_UNIX, SOCK_SEQPACKET, 0, sockets)`。一端留在 `system_server`（`InputPublisher`），另一端通过 Binder 传给应用（`InputConsumer`）。`SOCK_SEQPACKET` 保留了消息边界，这对“一条事件就是一个完整结构”的场景很合适。

为什么不用 Binder？三个实际原因：

第一，**Binder 是调用-返回模型，输入是流**。一次触摸会产生一串事件，用 Binder 意味着每个事件一次调用，还要处理事务缓冲区的大小限制。socket 有内核缓冲，写进去就返回，读端自己按节奏取。

第二，**需要背压**。应用处理不过来的时候，分发器不应该无限往里塞。socket 的发送缓冲满了，`publishMotionEvent()` 返回 `WOULD_BLOCK`，分发器就停下来等——这就是天然的流控，不需要在协议层再实现一遍。

第三，**需要 fd 级监听**。应用侧要把“有事件可读”挂到主线程的 `Looper` 上（`ALOOPER_EVENT_INPUT`），这样它就能和别的消息一起被调度。socket 天然支持这个，Binder 不支持。

协议是三步：

```text
InputDispatcher                     App
     |                               |
     |-- publish(event) ------------>|   写进 socket
     |                               |   consume() 取出
     |<---------- finish(handled) ---|   处理完，回执
     |                               |
```

`publish` 之后，这条事件就在 `OutboundQueue` 里等着。应用处理完调 `finishInputEvent(event, handled)`，信号回到分发器，分发器把它从 `OutboundQueue` 移走，并取消计时器。`handled` 这个布尔值会一路传回去，最终影响一些系统行为（比如按键是否被消费、返回键要不要继续往上传）。

如果应用在一段时间内没有 finish，分发器除了等，还会做一件事：**把这次超时上报给系统**（内部走 `notifyANR`），由 `ActivityManagerService` 决定要不要弹出那个所有人都见过的对话框。

![InputChannel 上的三段式协议](/images/android-input-system/07-channel.webp)

> 图里把 `publish`、`consume`、`finish` 三步画在一对 socket 上，并标出超时计时器的起止点。注意计时从“发出”开始，不是从“手指按下”开始，中间那些排队时间是不计入的——这也是为什么 ANR 时长和用户感知时长经常对不上。

还有一个细节：通道是**每个窗口一对**，不是每个应用一对。应用有多个窗口（主窗口、对话框、`PopupWindow`），就有多对通道，各自独立计时。这解释了一个常见现象：主界面卡住的时候，一个独立窗口的弹窗仍然能响应——它们的输入通道是分开的。

## 7. 进了应用：责任链与那次 vsync

事件从 socket 进入应用进程，第一个接手的是 `InputEventReceiver`。

`ViewRootImpl` 在创建时拿到窗口的 `InputChannel`，构造一个 `WindowInputEventReceiver`。在原生侧，`NativeInputEventReceiver` 持有 `InputConsumer`，把 socket fd 注册到主线程的 `Looper` 上。有事件可读时，`consumeEvents()` 把一批事件读出来，通过 JNI 回调到 Java 层，Java 层再放进 `ViewRootImpl` 的输入队列。

接下来的路径是：

```text
enqueueInputEvent(event)
  → doProcessInputEvents()
      → deliverInputEvent(q)
          → mFirstInputStage.deliver(q)
              → ... InputStage 链 ...
```

`InputStage` 是一条责任链，从外到内依次是：

```text
NativePreImeInputStage      ← 最先，给原生层的输入法/系统一个机会
ViewPreImeInputStage        ← 给 View 一个 IME 之前的机会
ImeInputStage               ← 问输入法要不要这个按键
EarlyPostImeInputStage      ← 系统侧的一些处理
NativePostImeInputStage     ← 原生层收尾
ViewPostImeInputStage       ← ★ View 分发在这里
SyntheticInputStage         ← 合成事件（无障碍等）
```

每一级返回三种结果之一：`FORWARD`（我不处理，往下传）、`FINISH_HANDLED`（我处理了）、`FINISH_NOT_HANDLED`（我看过，不处理，但到此为止）。`FINISH_HANDLED` 会一路冒泡回 `ViewRootImpl`，最终变成 `finishInputEvent(event, true)`。

绝大多数人关心的“事件分发”发生在倒数第二级 `ViewPostImeInputStage`：它调用 `mView.dispatchPointerEvent(event)`，才轮到 `DecorView`、`ViewGroup`、`View` 那一套。所以你在 `onTouchEvent` 里看到的事件，前面已经过了五道关卡。这五道关卡都是同步的、都在主线程上。

![应用侧的责任链](/images/android-input-system/08-stages.webp)

> 左边是七级责任链，`ViewPostImeInputStage` 是 View 分发的入口；右边是三种返回码、线程模型和批量消费；底部那一行是一帧之内回调的固定顺序。

### 为什么主线程被占住，输入就没了

上面这条链全部跑在主线程上。这不是实现细节，是设计：`InputEventReceiver` 把 fd 挂在主线程 `Looper` 上，事件回调就是主线程消息队列里的一条消息。

所以“主线程忙”和“输入没反应”是同一件事的两种说法。一个 200ms 的同步 IO，会让这两百毫秒里的所有触摸都堆在 socket 缓冲里；如果缓冲满了，分发器那边就开始 `WOULD_BLOCK`，事件开始积压；积压超过 1 秒，`STALE` 丢弃开始发生；再久一点，5 秒超时，ANR。

这里有个很重要的推论：**把触摸处理挪到子线程，并不会让“输入响应”变快**。事件到达主线程这一步是绕不开的，你只能让它到达之后尽快结束，或者把工作切碎、让出主线程。

### 批量消费与帧对齐

输入事件不是来一条处理一条。`ViewRootImpl` 会攒一批，等到帧时间再一起消费：`scheduleConsumeBatchedInput()` 把一次消费排进 `Choreographer` 的 `CALLBACK_INPUT` 回调，`doConsumeBatchedInput(frameTimeNanos)` 在那一帧的时间点上把攒着的事件一次取完。

`Choreographer` 的回调顺序是固定的：`CALLBACK_INPUT` → `CALLBACK_ANIMATION` → `CALLBACK_INSETS_ANIMATION` → `CALLBACK_TRAVERSAL` → `CALLBACK_COMMIT`。输入排在最前面，然后是动画，最后才是测量布局绘制。

这个顺序有讲究：输入必须在动画之前处理，否则动画用的还是上一帧的状态；遍历必须在最后，因为它要消费前面两步产生的所有变更。如果你在 `doFrame` 的某一环里做了重活，后面所有环节都会往后推，包括这一帧的绘制，于是这一帧就超时了。

## 8. 分发：DOWN 的那一刻，命运就定了

现在事件终于到了 `ViewGroup.dispatchTouchEvent()`。

这个方法的分支结构值得逐行读，因为几乎所有滑动冲突问题都能在里面找到答案：

```java
final boolean intercepted;
if (actionMasked == ACTION_DOWN || mFirstTouchTarget != null) {
    final boolean disallowIntercept =
            (mGroupFlags & FLAG_DISALLOW_INTERCEPT) != 0;
    if (!disallowIntercept) {
        intercepted = onInterceptTouchEvent(ev);
        ev.setAction(action);   // 复原，防止被 intercept 改坏
    } else {
        intercepted = false;
    }
} else {
    // 没有 target，又不是 DOWN：直接拦，不再问
    intercepted = true;
}
```

三个结论可以直接从这段代码读出来：

1. **`onInterceptTouchEvent` 只在 DOWN 和“已经有 target”的后续事件上被调用**。如果 DOWN 的时候没有落到任何子 View（比如点在空白处），后续的 MOVE 根本不会再去问 intercept，这个 `ViewGroup` 自己吃掉。
2. **`FLAG_DISALLOW_INTERCEPT` 一旦被设置，`onInterceptTouchEvent` 就不再被调用**，直到下一次 DOWN 把它清掉。这就是 `requestDisallowInterceptTouchEvent(true)` 的作用。
3. **intercept 的判断发生在分发之前**，所以你在 `onInterceptTouchEvent` 里改 event 是危险的，代码里那句 `ev.setAction(action)` 就是在防这个。

如果没被拦，就遍历子 View，从后往前（后绘制的在上面），逐个做命中测试：

```java
if (!canceled && !intercepted) {
    // ... 遍历 children ...
    if (dispatchTransformedTouchEvent(ev, false, child, idBitsToAssign)) {
        // 这个 child 接了，记进 TouchTarget
    }
}
```

`dispatchTransformedTouchEvent()` 做两件事：把坐标从父坐标系变换到子坐标系，然后调子 View 的 `dispatchTouchEvent()`。如果子 View 返回 true，就创建一个 `TouchTarget` 挂到链表上，把这个 pointer id 记进去。

之后的 MOVE 就不再重新做命中测试了——直接沿着 `TouchTarget` 链表发。这是**触摸的“粘性”**：一旦某个 View 接住了 DOWN，后续事件就一直是它的，直到手势结束或者被取消。

### TouchTarget 与多指

`TouchTarget` 不是单个 View，而是一个“View + pointer id 集合”的绑定。多指按下时，第二根手指的 DOWN 可能落在另一个子 View 上，于是链表里多一个 target，同一个 `MotionEvent` 里不同 pointer 会被拆给不同 View——这就是 `splitMotionEvents`。

`splitMotionEvents` 默认开启（`ViewGroup` 的 `setMotionEventSplittingEnabled`），这也是为什么两个手指同时点两个按钮都能响应。如果你希望整个 `ViewGroup` 作为一个整体接收触摸，把它关掉。

### ACTION_CANCEL 从哪来

`ACTION_CANCEL` 不是异常，是协议的一部分：“这条手势到此为止，别再等了”。它有几个常见来源：

- **父级 intercept**：父容器决定接管，会给已经接住的子 View 发 CANCEL。
- **窗口被移除或尺寸变化**：`View` 从窗口树上摘下来，或者窗口被重新布局，进行中的手势没法继续。
- **窗口失去焦点或被遮挡**：比如弹出一个对话框、来了一个悬浮窗。
- **系统手势接管**：边缘返回、多任务手势，SystemUI 在边缘区域接管了触摸流。
- **`splitMotionEvents` 与 target 消失**：某个 pointer 所在的 View 被移除，剩下的 pointer 需要重新组织。

收到 CANCEL 之后必须复位状态：停掉动画、清掉拖拽标记、把按钮的 pressed 状态撤掉。漏掉这一步的典型症状是“按钮按下去之后一直保持高亮”，或者“滑动到一半松手，列表还在惯性滚动”。

### onTouchEvent 里的那几个时间常数

`View.onTouchEvent()` 是点击行为的默认实现，它依赖 `ViewConfiguration` 里的几个常量：

| 常量 | 值 | 作用 |
|---|---|---|
| `TOUCH_SLOP` | 8 dp | 超过这个位移才算“移动”，否则算抖动 |
| `TAP_TIMEOUT` | 100 ms | 按下后多久之内移动，仍算“可能是一次点击” |
| `LONG_PRESS_TIMEOUT` | 500 ms | 按住多久触发长按 |
| `DOUBLE_TAP_TIMEOUT` | 300 ms | 两次点击之间的最大间隔 |

`TOUCH_SLOP` 是这里最容易被误解的。8dp 不是“手指抖动容忍度”，它是“点击与滑动的分界线”。低于 8dp 的位移，系统认为你还在点；超过之后，才开始考虑滑动。所以一个只有 5dp 位移的横滑，不会被识别成滑动——这就是为什么很小的滑块拖不动。

长按的 500ms 也是从 DOWN 开始算的，不是从“手指停稳”开始算。你在按下之后的第 400ms 才开始移动，长按仍然可能在 500ms 时触发。

![ViewGroup 的分发状态机](/images/android-input-system/09-viewgroup.webp)

> 左边是 DOWN 到 MOVE/UP 的五步：第二步决定拦不拦，第四步的命中结果决定了后面所有事件给谁。右边是 CANCEL 的来源，以及收到之后必须复位的三件事。下面四个常数划出了“点击”和“滑动”的边界。

### 滑动冲突的三条正路

滑动冲突是输入系统最常被问的问题，答案其实只有三条：

**第一条，在 `onInterceptTouchEvent` 里判定方向。** 注意判定要用 `TouchSlop`，而且要用“第一次超过 slop 的那个位移方向”，不是“当前位移方向”——后者在人手画弧线的时候会来回抖。更稳的做法是记录 DOWN 的坐标，在 MOVE 里算总位移，一旦某个轴超过 slop 就锁定这个方向，本次手势不再改。

**第二条，用 `NestedScrollingParent` / `NestedScrollingChild`。** 这是官方给的协作式方案：子 View 在滚动之前先问父级“你要不要先滚”，滚完了再问“剩下的你要不要”。`RecyclerView`、`NestedScrollView`、`CoordinatorLayout` 都是基于这套协议。它比 intercept 好在“协商”而不是“抢夺”，动画和惯性可以连贯。

**第三条，用 `requestDisallowInterceptTouchEvent(true)`。** 子 View 在处理自己的手势期间，请求父级别插手。注意它的生效时机：只能在 DOWN 之后调用，因为 DOWN 的时候父级还没决定要不要拦——而且父级如果已经在 DOWN 里拦了，这条请求根本不会生效。还有一个坑：`RecyclerView` 在滚动开始时会自己调这个方法，如果你的自定义父容器不处理 `FLAG_DISALLOW_INTERCEPT`，就会觉得“它怎么不听我的”。

这三条不是互斥的，实际项目里经常同时用：容器用 intercept 做粗略判定，内部用 nested scrolling 做精细协作，局部用 disallow 兜底。

### Compose 里的同一件事

Compose 应用只有一个真正的 `View`（`AndroidComposeView`），所以触摸仍然先走 `View` 分发，进了这个 View 之后才换成另一套模型。

区别在于“谁来接”由命中测试决定：`LayoutNode.hitTest()` 沿着布局树找到坐标命中的节点，得到一个 `HitTestResult`，然后事件按 `PointerEventPass.Initial` → `Main` → `Final` 三趟经过这些节点。三趟的意义是给不同层级的修饰符留出“先看”“处理”“后看”的机会——父级可以在 `Initial` 阶段先截一道，在 `Final` 阶段再做兜底。

`Modifier.pointerInput(key) { awaitPointerEventScope { ... } }` 里拿到的 `PointerInputChange` 有 `consume()` 方法，语义等价于 View 体系里“返回 true”：标记这个变更已被消费，后面的节点默认不再处理。`detectTapGestures`、`detectDragGestures`、`awaitEachGesture` 都建立在这套原语上。

移植的时候有一个容易踩的点：View 体系的“父级先拦截”和 Compose 的“三趟传递”不是一一对应的。把 `onInterceptTouchEvent` 的逻辑直接翻译成 `Initial` 阶段 `consume()`，经常会导致子节点的点击失效——因为 `Initial` 是从父到子，你先把事件吃了，子节点在 `Main` 阶段就看不到了。

## 9. 按键、焦点与返回手势

触摸是主线，但不是全部。按键走的是另一条路，而且比触摸更早被系统截胡。

### 入队之前：策略层

按键事件在进入分发队列之前，会先经过窗口策略（`PhoneWindowManager`）的 `interceptKeyBeforeQueueing`。音量键、电源键、耳机线控、部分组合键在这里就被处理掉了，根本不会出现在 `Activity.dispatchKeyEvent` 里。这解释了一个常见困惑：“我监听了音量键，为什么没收到？”——因为你监听的层级在策略层之后。

策略层可以做三件事：直接消费、改变事件（加 flag）、或者放行。放行之后事件才进入 `InputDispatcher` 的队列，按焦点窗口分发。

### 焦点：按键的收件人

触摸事件有 `TouchState`，按键事件有 `mFocusedWindowHandle`。焦点窗口由 WMS 维护，通常是当前最上层的、可获得焦点的窗口。事件发给它，由它再分给内部的焦点 View。

这里有个分水岭：**touch mode**。用户在触摸屏上操作过之后，系统进入 touch mode，View 树里不再有“获得焦点的 View”（`isInTouchMode()` 为 true）。这时候按键事件仍然会到 Activity，但没有哪个 View 处于 focused 状态，`onKeyDown` 只能落在 Activity 自己身上。

从触摸模式切回按键模式，需要一个方向键或者 Tab 之类的非触摸事件。切换的瞬间，系统会调用 `View.requestFocus()` 把焦点还给某个 View——通常是布局里第一个可聚焦的。

### IME 插在中间

输入法的按键处理发生在 `ImeInputStage`，位置在 View 分发之前。当前有输入法连接、并且输入法想处理这个键的时候，事件不会往下走到 View。

比如全屏编辑模式下，输入法自己画了一个编辑区，方向键、退格都要它先处理；拼音输入法在候选词展开时，数字键和空格也要它先吃。这个机制让输入法能做很多“看起来像系统行为”的事。

如果你想在输入法之前插一脚，`Activity.dispatchKeyEventPreIme()` 是那个口子。返回键的旧式处理经常用它：输入法展开时按返回，先收键盘，而不是退出页面。

![按键与焦点的一条支线](/images/android-input-system/10-keys.webp)

> 图里是按键路径：策略层先过一遍，再按焦点窗口分发，到应用后先经 IME，再进 View。触摸路径的 `TouchState` 与按键路径的 `mFocusedWindowHandle` 是两套独立的状态。

### 返回手势：一次跨进程的交接

Android 13 引入预测性返回，把“返回”从一次离散的按键变成了一个可以跟手的连续手势。

边缘滑动由 SystemUI 的 `EdgeBackGestureHandler` 观察：它盯住屏幕左右边缘的一条窄带，判断起点、方向、是否落在排除区域里。确认是返回手势之后，它要做的事是把这条触摸流“交给”应用——因为返回动画、页面缩放、目标预览都要应用自己画。

交接靠的是触摸转移。系统有 `transferTouch` 的能力，把一条正在进行的触摸流从一个窗口转给另一个窗口；Android 14 又加上了 `InputTransferToken`，让带输入通道的 `SurfaceControlViewHost` / `SurfaceControl` 也能接收转移。对应用来说，看到的是 `OnBackInvokedCallback` 的 `onBackStarted()`、`onBackProgressed()`、`onBackCancelled()`、`onBackInvoked()`——Android 13 先给了 `onBackInvoked()`，14 补上前三个，动画才能跟着手指走。

这一段的设计意图值得说一句：系统没有把返回手势“模拟成一次点击”发给应用，而是把原始的触摸流转过去。这样应用拿到的是真实的位移和速度，可以做出和手指同步的动画；代价是应用必须自己处理中途取消——用户在滑到一半时反悔，`onBackCancelled()` 会被调用，你的动画要能倒回去。

### 笔、鼠标和手柄

手写笔是触摸的一个变体：同样的 `MotionEvent`，但 `getToolType()` 是 `TOOL_TYPE_STYLUS`，多出压力、倾斜、悬停距离。笔的采样率通常比手指高，延迟要求也更苛刻，所以压感笔的应用经常要自己做预测和笔迹平滑。

鼠标的特别之处是 hover：没有按下的移动也会产生 `ACTION_HOVER_MOVE`，用于更新光标形状和 tooltip。触摸板是间接设备，坐标要经过加速度和滚动换算，走的是 `TouchpadInputMapper`。

手柄和旋钮的语义更接近“按键 + 轴”，一般不需要应用直接处理，除非你在做游戏或者车机。

## 10. 手感：延迟和抖动是两件事

到目前为止我们讲的都是“事件怎么走”。但用户评价的不是链路，是手感。而手感由两个独立的量决定：**平均延迟**和**延迟的抖动**。

平均延迟决定“重不重”。稳定在 60ms 的滑动，感觉是“有点黏”；稳定在 40ms，感觉是“正常”；稳定在 20ms，感觉是“很跟手”。这条曲线在 60ms 以下比较平，超过 100ms 之后急剧变差。

抖动决定“顺不顺”。平均 40ms、方差很大的系统，感觉比稳定 60ms 更差。原因是人的运动预测能力很强：如果你的手指匀速移动，画面也匀速滞后，大脑会自动补偿；但如果滞后量忽大忽小，补偿就失效了，主观感受是“卡”或者“不跟手”，即使帧率统计上并没有掉帧。

抖动从哪来？几个主要来源：

- **采样与帧的相位漂移**，前面讲过，重采样能缓解但不能消除。
- **主线程的不均匀占用**：某一帧做了 GC，这一帧的处理就推后，下一帧又恢复正常，形成节奏上的顿挫。
- **刷新率切换**：从 120Hz 切到 60Hz 的那一瞬间，延迟会跳变一倍。很多设备的“滑动开头很顺、滑到一半变卡”，就是这个切换点。
- **合成跳帧**：`SurfaceFlinger` 因为某个 layer 没准备好而推迟合成，整个屏幕的一次刷新就被跳过了。

![延迟预算与抖动](/images/android-input-system/11-latency.webp)

> 上面那条瀑布里，每一段的宽度就是它占的时间，颜色标出它属于哪个环节。左下的两条分布说明：平均低但尾巴长的系统，手感比稳定但慢的系统更差。右下是四个现象到原因的对照。

### 一张用来对账的表

排查“卡”的时候，先确定你面对的是哪一种：

| 现象 | 更可能的原因 | 该看什么 |
|---|---|---|
| 一直慢半拍，但节奏均匀 | 链路本身长，或应用处理固定耗时 | `InputReader` 到上屏的总时长、绘制耗时 |
| 时快时慢，没有规律 | 主线程占用不均、GC、锁竞争 | trace 里主线程的空洞、`Choreographer` 跳帧 |
| 滑动开头顺，后面变卡 | 刷新率切换、惯性滚动衰减 | 帧率变化、`FrameTimeline` 的 deadline |
| 点击后要等一会儿才变色 | 点击处理里有同步工作，或 ripple 动画延迟 | `onTouchEvent` 的耗时、动画起始时间 |
| 完全没反应，第二次才成功 | 事件被取消/丢弃，或命中区域不对 | `dumpsys input` 的队列、`input` 分发日志 |

这张表不能替代 trace，但能让你在打开 Perfetto 之前就知道该找什么。

## 11. 怎么看见它

输入系统的调试工具有点多，各有各的盲区。按“看哪一段”来分，大致是这样：

| 工具 | 看哪一段 | 盲区 |
|---|---|---|
| `getevent` | 内核事件、采样率、原始坐标 | 看不到 Android 层的任何加工 |
| `dumpsys input` | 设备状态、mapper 参数、队列、TouchState | 是快照，抓不到瞬间 |
| `dumpsys window` | 窗口布局、可触摸区域、flags | 需要和窗口名对上 |
| Perfetto | 全链路时序、线程调度、Binder | 要会读 trace，体积大 |
| 应用埋点 | 你关心的那一段 | 只能看到自己进程内 |
| 高速相机 | 端到端真实延迟 | 成本高，不能常驻 |

### getevent：看最原始的东西

```bash
adb shell getevent -lt /dev/input/event3
```

`-l` 打印符号名，`-t` 打印时间戳。第一件事是确认采样率：连续两个 `SYN_REPORT` 之间的时间差，就是报点间隔。如果看到 8ms 左右，就是 120Hz 采样；16ms 就是 60Hz；忽大忽小说明固件在动态调整。

第二件事是确认坐标范围。`getevent -p` 会打印设备能力，包括每个轴的 `min`/`max`。如果你的应用拿到的坐标和这里对不上，问题就在换算那一段。

### dumpsys input：一次完整的快照

```bash
adb shell dumpsys input
```

输出分三段：`Event Hub State`、`Input Reader State`、`Input Dispatcher State`。

Reader 段最有用的地方是 `Touch Input Mapper` 的 `Parameters`（变换参数对不对）和 `Current Raw State` / `Current Cooked State`（换算结果对不对）。

Dispatcher 段最有用的地方是 `FocusedWindows`（按键会发给谁）、`TouchStatesByDisplay`（当前进行中的手势落在哪个窗口）、以及四条队列的长度。官方文档给了一个很实用的技巧：**摸着屏幕的同时 dump**，`TouchStates` 会告诉你系统认为你在摸哪个窗口。如果那个窗口不是你预期的，问题就在窗口的 `touchableRegion` 或层级上。

### Perfetto：把时间摊开

输入相关的内容主要看两个地方：

一是 atrace 的 `input` 分类。开了之后，`system_server` 里会多出 `InputReader` 和 `InputDispatcher` 线程的 slice，能直接看到事件在队列里待了多久。

二是专门的输入事件 data source：`android.input.inputevent`。它可以记录具体的事件内容（坐标、action），配置里通过 `trace_mode` 决定是只记规则命中的事件（`TRACE_MODE_USE_RULES`）还是全记（`TRACE_MODE_TRACE_ALL`）。全记的模式数据量很大，通常只在复现特定问题时开。

应用侧，`ViewRootImpl` 在分发时会打一个 `deliverInputEvent` 的 trace slice。把这条 slice 和上一帧的绘制、下一帧的合成对齐，就能算出“从事件到像素”的完整时间。

### 埋点：几个容易错的口径

- **用 `eventTime` 而不是 `System.currentTimeMillis()`。** 前者是 `uptimeMillis` 基准，和 `Choreographer` 的帧时间同一个时钟；后者会被 NTP 调整，跨进程比较时还会遇到时钟偏移。
- **区分 `getEventTime()` 和 `getDownTime()`。** 前者是这条事件产生的时间，后者是这次手势开始（DOWN）的时间。算“这次点击用了多久”要用后者。
- **别在 `onTouchEvent` 里做耗时统计的重活。** 埋点本身的开销会污染被测量的对象，尤其是高频的 MOVE。
- **`finishInputEvent` 的时机不由你控制。** 它是框架在 stage 链返回之后调的，你在 `onTouchEvent` 返回之后做的事（比如 post 到 Handler 的动画）不在计时范围内。

### 注入事件的局限

```bash
adb shell input tap 540 1200
adb shell input swipe 540 1800 540 600 300
```

这些命令走的是 `injectInputEvent`，会真正进入 `InputDispatcher`。但它们和真实触摸有几处不同：

- 时间戳是注入时刻，不是“手指该在的时刻”，所以在 trace 里看不到真实的采样节拍。
- 一个 swipe 是几次离散的 MOVE，不是连续的采样流，重采样和预测的逻辑基本不生效。
- 没有压力、面积、工具类型，很多依赖这些字段的逻辑走不到。
- 注入需要 `INJECT_EVENTS` 权限，普通应用拿不到；`adb shell` 是以 shell 身份注入的。

所以“用 `adb shell input` 复现不了”不代表用户遇不到。这类问题得靠真机手动操作或者专门的测试设备。

## 12. 十三个坑

前面按链路讲，这一节按事故现场讲。这些在真实项目里反复出现，多数不是技术难题，而是认知偏差。

### 分发

**点击穿透。** 一个全屏的“加载中”遮罩，如果 `FLAG_NOT_TOUCHABLE` 没设，它会吃掉所有触摸；如果设了但 `touchableRegion` 没跟着更新，它又会漏掉本该拦截的部分。判断依据不是“看起来透不透明”，是 `touchableRegion` 和 flags。

**命中区域和视觉区域不一致。** 一个带阴影的卡片，阴影部分通常不在 `touchableRegion` 里；一个圆形的浮动按钮，它的可触摸区域仍然是外接矩形。用户点“卡片边缘”没反应，往往是因为点在阴影上。

**`onInterceptTouchEvent` 返回 true 之后忘了复位。** 子 View 收到 CANCEL 之后如果没停掉动画、没清掉 pressed 状态，视觉上就会卡在中间态。CANCEL 是正常流程，不是错误流程。

**`requestDisallowInterceptTouchEvent` 调用太早。** 它是子 View 用来告诉父级“这段时间别插手”的，方向是从下往上。在 DOWN 被分发到子 View 之前调用没有意义；在 `onInterceptTouchEvent` 里面调用更没意义——那时父级正在决定要不要拦，你说什么都晚了。它只在“子 View 已经开始处理手势”之后才起作用。

**多指的 index 混用。** `getActionIndex()` 返回的是当前事件里的索引，不是 pointer id；`findPointerIndex(id)` 才是从 id 找索引。`ACTION_POINTER_DOWN` 的 `actionIndex` 和 `getPointerId(actionIndex)` 要配合用，混用会拿到错的手指。

### 生命周期

**View 被移除导致 CANCEL。** 列表滚动回收、Fragment 切换、`PopupWindow` dismiss，都会让进行中的手势收到 CANCEL。如果你的拖拽状态机只在 `ACTION_UP` 里复位，就会永远卡在“拖拽中”。

**窗口尺寸变化导致 CANCEL。** 键盘弹出、分屏调整、旋转屏幕，窗口重新布局的瞬间手势会被取消。这时候如果正在做“按住拖动”，需要重新开始。

**`onDetachedFromWindow` 之后还在等事件。** View 已经不在窗口树上，不会再有事件进来，但你的定时器、动画、协程可能还在跑。要显式取消。

### 对象与线程

**异步持有 `MotionEvent`。** `MotionEvent` 有一个 10 个对象的回收池，`recycle()` 之后对象会被复用。如果你把事件 post 到另一个线程，或者存进一个集合里稍后处理，必须用 `MotionEvent.obtain(event)` 复制一份；直接持有原引用，会拿到别人的数据，或者触发“recycled twice”的异常。要长期保存就存坐标，不要存事件。

**在主线程做重活。** `onTouchEvent` 里读数据库、解析 JSON、同步网络请求——这些都会让 `finishInputEvent` 推迟，5 秒之后就是 ANR。更常见的是“没到 5 秒，但已经明显卡顿”。

### 测量与验证

**用 `adb shell input` 测手感。** 注入事件的时序和真实触摸完全不同，测出来的“响应时间”没有参考价值。要测手感只能用真手指，或者用能模拟真实采样流的测试设备。

**在模拟器上验证延迟。** 模拟器的输入来自宿主机鼠标，采样率和时间戳都不真实；云真机的触摸也是注入的。延迟类问题必须在物理设备上测。

**把平均值当结论。** 前面说过，手感由分布决定，不是由均值决定。至少要看 P50、P90、P99，以及“最差的那一帧有多差”。

## 13. 尾声：回到那次点击

回到地铁上那次点击。第二次点成功了，第一次没有。可能是第一次的 DOWN 被列表的滚动判定吃掉了（位移超过了 8dp 的 slop），可能是按钮在被点击的瞬间刚好收到一个 CANCEL，也可能是主线程正在做一个 300ms 的同步操作，事件在 socket 里排队，等轮到它的时候已经 stale 了。

三种可能对应三个完全不同的修复：第一种要调 `TouchSlop` 或改布局，第二种要查 CANCEL 的来源，第三种要把同步操作挪走。如果不看链路，你只能猜。

输入系统值得带走的能力也是三样，和讲启动流程那篇的结构相同，内容不同：

**能画出链路。** 知道一次触摸经过内核、`InputReader`、`InputDispatcher`、socket、`ViewRootImpl`、`ViewGroup`、`View`，每一段在哪个线程上，哪一段会等谁。

**能分清三个时刻。** 内核时间戳、`eventTime`、上屏时间，三者的差值分别对应不同的延迟来源，混着用会得出互相矛盾的结论。

**能判断“这是延迟还是抖动”。** 这两个问题的修法完全相反：延迟要减工作量，抖动要减不确定性。把抖动当延迟治，你会去优化一段本来就不慢的代码。

Android 的输入系统这些年变了不少：Android 9 前后加了 `InputClassifier`，Android 12 之后重采样和帧对齐越来越细，Android 13 把返回变成了手势，Android 14 给手势加了转移令牌，手写笔和折叠屏又在不断往这条链上加新的设备类型。但那条主干——内核报状态、Reader 加工、Dispatcher 找窗口、socket 传过去、主线程分发到 View——从 Android 1.0 到现在没有本质变化。

理解了这条主干，新版本带来的新 API 只是多了一个可以插进去的位置，而不是一套需要重新背诵的流程。

## 附：版本速查

| 能力 / 行为 | 起始版本 | 说明 |
|---|---|---|
| Linux 多点触控协议 B | 内核 2.6.36+ | `ABS_MT_SLOT` + `ABS_MT_TRACKING_ID` |
| `InputChannel` 用 `socketpair` | 早期 | `SOCK_SEQPACKET`，publish/consume/finish |
| `InputDispatcher` 5 秒分发超时 | 早期 | 常量 `DEFAULT_INPUT_DISPATCHING_TIMEOUT` |
| `InputClassifier` 阶段 | Android 9 前后（2017 年底提交） | `InputReader → InputClassifier → InputDispatcher` |
| `MotionEvent` 回收池 | 早期 | 10 个对象，`obtain()` / `recycle()` |
| 陈旧事件超时 1 秒 | 较新版本 | 老代码是 10 秒 |
| 系统手势导航 | Android 10 | 边缘返回由 SystemUI 的 `EdgeBackGestureHandler` 观察 |
| 预测性返回（`OnBackInvokedCallback`） | Android 13（API 33） | 先只有 `onBackInvoked()` |
| 预测性返回动画（started/progressed/cancelled） | Android 14（API 34） | 让动画能跟手 |
| `InputTransferToken` | Android 14 | 向 `SurfaceControlViewHost` / `SurfaceControl` 转移触摸 |
| 手掌触控标识 | Android 13+ | 系统以 `MotionEvent` 取消手掌接触 |
| `android.input.inputevent` trace 源 | Android 12 前后 | Perfetto 的输入事件 data source |
| 触控刷新率提升计时器 | AOSP 属性，厂商配置 | `ro.surface_flinger.set_touch_timer_ms` |

## 参考资料

- [AOSP：`InputManager.h`（三个线程的分工）](https://android.googlesource.com/platform/frameworks/native/+/53852a5c891ea82b85391eec145c2ac9c2aaed23/services/inputflinger/InputManager.h)
- [AOSP：`InputDispatcher.cpp`](https://android.googlesource.com/platform/frameworks/native/+/refs/heads/main/services/inputflinger/dispatcher/InputDispatcher.cpp)
- [AOSP：`InputReader.cpp` / `TouchInputMapper.cpp`](https://android.googlesource.com/platform/frameworks/native/+/refs/heads/main/services/inputflinger/reader/mapper/TouchInputMapper.cpp)
- [AOSP：`InputTransport.cpp`（socketpair 与协议）](https://android.googlesource.com/platform/frameworks/base/+/cbee6d6ede0499fb4a2c00bfc00d5db8d9ed5139/libs/ui/InputTransport.cpp)
- [AOSP：`InputClassifier.cpp`](https://android.googlesource.com/platform/frameworks/native/+/473174ea68fa5703ef162d85fe2805d7d313e41a%5E%21/services/inputflinger/InputClassifier.cpp)
- [AOSP：`ViewRootImpl.java`](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/core/java/android/view/ViewRootImpl.java)
- [AOSP：`ViewGroup.java`](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/core/java/android/view/ViewGroup.java)
- [AOSP：`ViewConfiguration.java`](https://cs.android.com/android/platform/superproject/main/+/main:frameworks/base/core/java/android/view/ViewConfiguration.java)
- [AOSP：`MotionEvent.java`](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/core/java/android/view/MotionEvent.java)
- [Linux 内核：多点触控协议](https://docs.kernel.org/input/multi-touch-protocol.html)
- [Linux 内核：`event-codes.rst`](https://docs.kernel.org/input/event-codes.html)
- [Android 官方：`dumpsys` 的 input 段](https://developer.android.com/tools/dumpsys)
- [Android 官方：手势导航与预测性返回](https://developer.android.com/develop/ui/views/touch-and-input/gestures/gesturenav)
- [Android 官方：手写笔与手掌拒绝](https://developer.android.com/develop/adaptive-apps/cookbook/stylus-palm-rejection)
- [Android 官方：诊断和修复 ANR](https://developer.android.com/topic/performance/anrs/diagnose-and-fix-anrs)
- [Android 官方：多屏输入路由](https://source.android.com/docs/core/display/multi_display/input-routing)
- [Android 官方：WinScope / 输入事件抓取](https://source.android.com/docs/core/graphics/winscope/capture/adb)
- [`InputTransferToken` API](https://developer.android.com/reference/android/window/InputTransferToken)
