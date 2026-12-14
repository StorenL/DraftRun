---
title: 从 boot 镜像到 ART 方法：Xposed、LSPosed 与 Magisk 的原理
dek: 启动镜像、Zygisk 与 ART 入口
excerpt: 刷入修补过的启动镜像，Magisk 就装上了；再刷 LSPosed，模块只进勾选过的那个应用。这几步分别落在启动镜像、Zygote 的特化路径和一个 Java 方法的入口点上。文中按一次启动的顺序把它们分开讲清楚。
date: 2026-12-14
time: 22:41
minutes: 50
tag: Android
hot: true
note: 文中版本状态截至 2026 年 12 月；不同机型、ROM 与 ART 实现会改变具体行为。本文只讨论公开实现与原理，不提供安装步骤或绕过完整性检查的方法。
---
![封面：从 boot 镜像到 ART 方法](/images/android-xposed-lsposed-magisk/00-cover.webp)

一台解锁了 Bootloader 的手机刷入修补过的启动镜像。重启后，Magisk 显示已安装，`su` 可用。接着刷入 LSPosed，重启；LSPosed 里有一个模块，只勾选了一个购物应用。强制停止该应用再打开，模块进入这个进程；取消勾选，再强制停止，模块从进程里消失。

几个操作分别落在启动镜像、Zygote 的 fork 路径和一个 Java 方法的入口上。它们经常出现在同一份“root 后必装”清单里，很少被分开解释。

这篇按一次启动的顺序走：Magisk 如何在 Android 用户态开始前进入，Zygisk 如何把原生模块放进 Zygote 的特化路径，LSPosed 如何把 Java 框架和模块送进选中的进程，最后落到 ArtMethod 的入口点。原版 Xposed 会作为对照出现：它没有这些注入层，直接把 Zygote 的起点和 ART 一起改了。

文中的源码以 Magisk 31.1、LSPosed 1.9.x 的公开仓库和 LSPlant 的公开代码为主，Android 版本跨度造成的差异单独说明。不提供安装步骤，也不讨论绕过完整性检查的方法。

## 1. 三个名字，三个层次

Android 的启动可以粗分成三段：Bootloader 把控制权交给内核，内核启动用户态 init，init 拉起 Zygote，Zygote 再 fork 出应用进程。Magisk、Zygisk 与 Xposed 系列分布在从内核之后到应用进程之间的几个交界处。

![三个层次：启动镜像、Zygote 与方法入口](/images/android-xposed-lsposed-magisk/01-three-layers.webp)

三个层次各自解决的问题不同：启动与挂载、原生注入、Java 方法。原版 Xposed 走的是替换系统文件、把框架放进 Zygote 的路径。

### 1.1 root、注入与 hook

**root 给进程的是一组身份与权限。** 它包括 uid、capability、SELinux 域，以及可选的挂载命名空间。仅把 uid 改成 0 并不足以访问所有文件，Android 的 SELinux 还会按域裁决。MagiskSU 的做法是把 root shell 放进 `u:r:magisk:s0` 域，并为它按需切换到目标进程的挂载命名空间；其他进程仍按原来的策略运行。

**hook 改的是调用路径。** Java 方法在 ART 中有对应的 `ArtMethod`，调用者最终会跳到它的某个入口点。hook 引擎把入口点改成自己的跳板，在合适的时机执行回调，再决定是否调用原方法。

**injection 是让代码出现在目标进程的技术。** Magisk 通过启动镜像和守护进程获得 root，Zygisk 通过 Zygote 获得应用进程入口，LSPosed 在 Zygote 的帮助下把 Java 代码送进目标进程。注入与 hook 常一起出现，却不是同一件事。

最容易混的是权限：LSPosed 模块运行在目标应用的 uid 与 SELinux 域下，它只能访问该应用能访问的内容；要 root 必须再发一次 `su` 请求。Magisk 模块脚本以 root 运行，却不会自动获得 Xposed 的 `beforeHookedMethod` 回调。

### 1.2 Xposed 既是 API，也是一段已经结束的历史

模块开发时依赖的 Xposed，是 `de.robv.android.xposed` 这套 Java API：`IXposedHookLoadPackage`、`XposedBridge.hookMethod`、`XC_MethodHook`。安装与源码语境里的 Xposed，是 rovo89 的原版框架。

原版框架的官方支持停在 Android 8.1（API 27）。模块接口的版本在框架停更后仍继续变化：原版 Xposed 的 API 级别是 82；EdXposed 与 LSPosed 在兼容 82 的同时，把旧版 Xposed API 扩展到 93，例如 LSPosed 的 New XSharedPreferences 要求模块的 `xposedminversion` 至少为 93。再往后，LSPosed 还接入了独立的 libxposed API。

所以会出现“框架停更了，模块还能用”的情况。模块的 `AndroidManifest.xml` 里，`xposedminversion=82` 或 `93` 指的是模块 API 的级别，不是 Android 版本，也不是 LSPosed 的版本号。要求 82 的模块可以在原版 Xposed 与后续实现上加载；要求 93 的模块依赖 EdXposed 或 LSPosed 的扩展。

Xposed API 不规定模块怎样被注入，也不规定 hook 引擎怎样实现方法替换。它规定的是入口类、回调签名与 `XposedBridge` 上的方法。模块编译时只依赖这套接口，运行时由框架提供实现，这使 82 级别的模块能在原版、EdXposed 与 LSPosed 之间共用。

这篇文章用“原版 Xposed”指那套改写 `app_process` 与 `libart.so` 的实现，用“Xposed API”指模块接口。

### 1.3 Zygisk 的位置

Zygisk 是 Magisk 从 v24.0 引入的一个功能，不是 Xposed 的后续版本。它给模块提供原生层的挂载点：`preAppSpecialize` / `postAppSpecialize`、`preServerSpecialize` / `postServerSpecialize`、JNI 方法表 hook、PLT hook，以及一个以 root 身份运行的 companion 进程。它没有 `beforeHookedMethod` 这类 Java 回调。

LSPosed 的原生部分就是一个 Zygisk 模块。它借助 Zygisk 的回调，把 LSPDex 与 LSPlant 送进目标进程，再由 LSPlant 完成 Java 方法层的 hook。

层次之间可以组合。Zygisk 模块可以只做原生 hook，也可以在原生层加载一个 Java hook 引擎；LSPosed 模块可以完全不写 native 代码，只用 Xposed API。能力边界由代码最终运行的位置决定，名字本身不能说明权限。

依赖关系可以这样排：Magisk 提供启动镜像、root 与 Zygisk；Zygisk 提供 Zygote 里的原生回调；LSPosed 用这些回调把 Java 框架和模块送进选中的进程；Xposed 模块在 Java API 之上编写逻辑。原版 Xposed 不在这条链上：它需要直接替换系统文件，也可以由 Magisk 把这些文件挂载进去。

所以读一份安装说明时，需要区分它装的是 root 管理器、注入层、hook 引擎还是模块。四类文件的安装方式、重启时机与卸载方法都不同。Magisk 的模块页里可能出现 LSPosed，LSPosed 的模块页里又出现另一个 APK；界面把它们放在同一个列表里，不表示它们运行在同一个进程里。

## 2. Magisk 从哪里开始：启动镜像里的第一段代码

Magisk 的起点在 Android 用户态最前面。正常启动时，内核挂载 ramdisk 并执行 `/init`；它初始化文件系统、加载 SELinux 策略、解析 `init.rc`，再把 Zygote 拉起来。要让自己的代码在这个位置运行，需要改启动镜像。

这一步以解锁 Bootloader 为前提。Bootloader 在加载镜像前会按 Android Verified Boot 校验签名；修补过的镜像过不了这项检查，锁定的 Bootloader 会拒绝启动它。有的设备还需要在刷入时处理 `vbmeta`，关闭 verity 与 verification。

Magisk 没有绕过这项校验，也没有借助内核漏洞。它选择了一条正规但需要解锁的路径：把修改过的镜像刷进去，在拥有控制权的设备上建立 root。

### 2.1 修补启动镜像

启动镜像里除了内核，还有一段 ramdisk。Android 的 init、一些 rc 文件和启动早期需要的二进制都在里面。设备的镜像布局不尽相同，可能是 `boot`、`init_boot`、`vendor_boot` 或 `recovery`；Magisk 的安装流程会根据设备选择，但它修改的对象始终是带 ramdisk 的那一段。

`magiskboot` 负责解包与重打包。它往 ramdisk 里加入 `magiskinit` 和 Magisk 的文件，把启动入口从原来的 `/init` 改为 `magiskinit`；原始 init 会保留下来，等 `magiskinit` 完成自己的准备工作后再执行。内核本身没有被替换。

开机时，内核仍按原样启动，ramdisk 里的 `magiskinit` 作为用户态程序运行。它的身份是 init，处在 SELinux 策略尚未最终生效、`/data` 还没有解锁的更早阶段。

这解释了 Magisk 为什么能改 SELinux 策略、为什么能比 Zygote 更早挂载模块，也解释了为什么它不能靠一个普通应用去完成同样的事。

修补后的镜像在 Bootloader 看来已经不再是原厂镜像。解锁状态下，一些设备启动时会显示警告，或把 verified boot 状态标成 unlocked 或 orange；这些信号会在系统启动后被应用读取，也是第 9 节讨论检测时的一条线索。

### 2.2 magiskinit 的任务

`magiskinit` 先挂载 `sysfs`、`procfs`、`devtmpfs` 这些启动早期必需的文件系统，然后在不同代际的 Android 上处理 system-as-root 和两阶段 init。Android 10 之后大量设备采用 2SI：第一阶段 init 负责挂载动态分区，然后把根切换到 `/system`，执行第二阶段 init。Magisk 会在第一阶段把 `magiskinit` bind mount 到 `/system/bin/init`，让原生 init 先完成挂载，控制权回到 `/system` 后再由 `magiskinit` 完成注入。

它还会把 Magisk 的启动服务写进 init 的 rc 文件，处理 `overlay.d`，并让 init 加载一份打过补丁的 SELinux 策略。2SI 设备上的做法是给 init 设置 `LD_PRELOAD`，用 `init-ld` hook `security_load_policy`，在策略写入内核前修改它；更早的 Treble 设备则替换 `selinuxfs` 里的加载节点，用 FIFO 停住 init 直到替换完成。

`sepolicy.rule` 来自模块，但在 `/data` 解密前就需要进入策略，所以 Magisk 会把它们放在 pre-init 存储里，早期启动时读回。这些规则在 `post-fs-data` 之前就已进入内核策略，不是模块脚本运行时才生效。补丁后的策略还会建立 `magisk` 域、`magisk_file` 类型，并给 `zygote`、`shell`、`untrusted_app` 等客户端域开放连接 Magisk 套接字的权限。后面的 `su` 与 Zygisk 都依赖这些规则。

这些操作完成后，它恢复原始 init 的执行。之后 Android 的 init 照常解析 rc、启动服务、挂载 `/data`，Zygote 也会照常启动。Magisk 的介入点到此结束，留下的结果有三样：一个被修改过的 SELinux 策略、一组注入的启动服务，以及一个在等待 `/data` 就绪后启动的 root 守护进程。

这几步都在用户态完成。`magiskinit` 能改策略，是因为它在策略加载前获得了控制权；它没有把自己的代码放进内核。

### 2.3 magiskd 与启动阶段

`/data` 解密并挂载后，init 触发 `post-fs-data`。Magisk 在这个阶段启动 `magiskd`，执行通用脚本与模块的 `post-fs-data.sh`，处理 `system.prop`，并构建模块挂载树。

`post-fs-data` 是阻塞阶段，官方给模块脚本留了 35 秒，整个阶段约 40 秒。Zygote 要等它结束才启动，所以一个卡在这里的模块会让开机时间变长，甚至超时进入失败计数。之后的 `late_start` 阶段执行 `service.sh`，不阻塞启动。`sys.boot_completed=1` 时，Magisk 重置失败启动计数，并最终确定 Zygisk 的状态。

连续两次没有走到 boot-complete，Magisk 会进入安全模式，禁用所有模块与 Zygisk。这个设计为模块引发的 bootloop 留了恢复路径。它只按“能否完成启动”判断，一个能开机但会弄坏某个应用的模块不会因此被禁用。

安全模式按启动是否完成来判定。模块在 `service.sh` 里延迟触发的问题、某个应用启动后才出现的崩溃，不会计入这个计数器。它解决的是无法进入系统的情况，不是所有模块故障的通用恢复手段。

Magisk 的管理器 App 是前端。`su`、模块挂载、Zygisk 开关与启动脚本分别由守护进程、挂载表和启动服务负责；管理器不在时，root 环境仍然存在。

![Magisk 的启动路径：magiskinit、原始 init、post-fs-data](/images/android-xposed-lsposed-magisk/02-magisk-boot.webp)

从 Bootloader 到 `post-fs-data`。`magiskinit` 把原始的 init 交还回去，Android 继续启动；模块挂载与 root 服务在 `/data` 可用之后由 `magiskd` 接管。

### 2.4 启动阶段与运行阶段的权限差别

Magisk 要从启动镜像进入，原因在于 Android 启动过程已经把根文件系统、属性服务、SELinux 策略与 Zygote 配置完了。一个应用进程即使后来拿到 uid 0，也仍然处在自己的 SELinux 域里，未必能修改系统属性、挂载或重新加载策略；这些能力的配置发生在它出生之前。要越过这些约束，要么在策略加载前获得控制权，要么借助内核漏洞绕过当前策略。Magisk 选择的是前一条路。

Zygisk 能进入 Zygote，同样依赖 Magisk 在启动阶段留下的环境：系统库路径里的 `libzygisk.so` 来自模块挂载树，`ro.dalvik.vm.native.bridge` 由 root 写入，模块所需的 SELinux 规则早已合并进内核策略。把 Zygisk 说成“一个装进 Magisk 的普通模块”会漏掉这层依赖。

## 3. 系统分区没有变：模块、挂载与 root

Magisk 模块经常被描述为 systemless。这个说法准确的部分是：模块文件放在 `/data/adb/modules`，通过挂载出现在系统路径上，磁盘上的 `/system`、`/vendor` 分区块没有被改写。它不表示模块没有副作用，也不表示模块运行在受限环境里。

### 3.1 模块是一组文件与脚本

一个已安装的模块是 `/data/adb/modules` 下的一个目录，不是常驻进程，也不是 APK 插件。目录里有模块身份、要叠加的文件，以及可选的脚本和策略规则。

```text
/data/adb/modules/demo/
├── module.prop
├── system/etc/hosts
├── zygisk/arm64-v8a.so
├── post-fs-data.sh
├── service.sh
├── system.prop
└── sepolicy.rule
```

`post-fs-data.sh` 与 `service.sh` 在各自的启动阶段以 root 运行；`system.prop` 由 resetprop 载入；`sepolicy.rule` 合并进内核使用的 SELinux 策略；`zygisk` 目录里是给 Zygisk 加载的原生库。Zygisk 关闭时，带 `zygisk` 目录的模块会被跳过。

这些脚本运行在 Magisk 自带的 BusyBox ash 中，`PATH` 也是 BusyBox 优先。`system` 目录在挂载阶段被处理，脚本只在启用的模块中执行。

模块的权限来自 `magiskd` 的 root 身份，没有应用沙箱，也不受 Android 运行时权限约束。`/data/adb` 的 0700 权限挡住的是普通应用，不是已经获得 root 的模块。一个模块可以在 `post-fs-data.sh` 里做任何 root 能做的事；`disable` 与 `remove` 标记只影响后续的挂载和清理流程。

模块的安装阶段还会执行 `customize.sh`，由它决定如何解压、依据 ABI 与 API 级别选择文件，或者写入额外的脚本。安装成功、下一次启动成功、运行时脚本执行成功是三个不同的事件。排障时只看到“模块已安装”没有意义，还需要确认它是否被挂载，`post-fs-data.sh` 是否返回，`service.sh` 有没有报错。

### 3.2 虚拟文件树与 bind mount

`post-fs-data` 阶段，`magiskd` 会读取所有启用模块的 `system`、`vendor`、`product`、`system_ext` 目录，在内存里构造一棵合并后的虚拟树。它把这棵树与设备上的真实目录逐项比较，再生成挂载操作。

普通文件用 bind mount 从模块目录挂到目标文件上，并重新挂载为只读。遇到目标不存在、目标是符号链接，或者模块要删除或替换一个节点时，直接 bind mount 不能解决，Magisk 会在 tmpfs 里重建父目录，把需要的文件逐个挂进去。`.replace` 会把整个目录换掉；字符设备 0:0 或空白文件节点会遮住原文件，达到删除效果。

整个过程没有写 `/system` 分区。dm-verity 校验的是块设备读出来的数据，而模块改变的是 VFS 层的挂载视图，块设备内容仍与 hash tree 对得上。

这也解释了两个日常现象。模块升级后要重启才完全生效，因为挂载在 `post-fs-data` 完成；OTA 之后 root 往往要重新处理，因为启动镜像会被更新覆盖。

这个过程发生在启动早期，Magisk 应用本身不会在运行中重新挂载模块目录。模块目录里文件的变化如果要体现在 `/system` 视图上，通常要等下一次启动重新构造；脚本直接写 `/data` 的内容不受这个限制，但那是脚本自己的行为，不是 systemless 挂载的一部分。

`magiskinit` 还支持启动镜像里的 `overlay.d`，它替换的是 rootdir 中的文件或追加 rc 脚本。这条路径不是 `/data/adb/modules` 的 systemless 机制，主要给内核或启动脚本开发使用。

![systemless 模块挂载：源文件树、合并树与运行时视图](/images/android-xposed-lsposed-magisk/03-magisk-mounts.webp)

模块的 `system` 目录在启动时被合并、绑定到只读分区的路径上。块设备与 dm-verity 的 hash tree 未变，改变的是进程看到的挂载视图。

### 3.3 resetprop 与 DenyList

模块可以用 `system.prop` 声明属性，也可以调用 `resetprop`。Android 的属性服务把 `ro.*` 属性设计成只读，`setprop` 改不了；`resetprop` 读取并修改属性区域，绕过属性服务。修改 `ro.*` 或使用 `-n` 时，`.rc` 里注册的 `on property:` 触发器不会执行。这一差别在排查启动行为时很关键。

另一个常被误解的是 DenyList。它不是隐藏开关。Magisk 会对选中进程的挂载命名空间卸载 Magisk 自己的 tmpfs 与模块挂载，并在强制状态下跳过 Zygisk 模块的加载。它撤掉的只是 Magisk 加进去的那部分视图；su 套接字、`magiskd`、属性值、系统里可观察到的启动状态都还在。

Magisk 曾经内置过隐藏功能：MagiskHide 在 v24.0 被移除，替换为 DenyList；v31.1 又移除了应用重打包（stub）隐藏，Superuser 请求也改为提前授权而非运行时弹窗。截至 2026 年 12 月，Magisk 本身不提供一套完整的隐藏方案，第三方模块可以另外补上。这个边界需要和 DenyList 的能力分开看。

因此，把一个应用加入 DenyList 只能让它在自己的命名空间里看不到部分挂载；它不能改变设备被解锁、启动镜像被修改、系统属性被改写这些事实。

从机制上看，DenyList 与“隐藏”的差别来自观察对象不同。Root 检测会问设备是否解锁、内核与系统属性是否被改、是否存在 Magisk 的文件和套接字；这些不在挂载命名空间里。DenyList 只改变特定进程看到的挂载，因此不能单靠它把一个已解锁、已改启动镜像的设备变成完整原厂状态。

### 3.4 一次 su 请求

`su` 的权限不是通过一个 setuid 的二进制授予的。客户端执行的是 Magisk 的 `su` applet，它向 `magiskd` 的 UNIX 套接字发请求；`magiskd` 校验对端进程的 uid 与可执行文件，查询授权数据库，然后 fork 出一个 root 子进程来执行 shell。

提权发生在守护进程派生的子进程里：它按请求切换 uid、gid、补充组、SELinux 上下文和挂载命名空间，设置 capability，然后把 shell 的输入输出通过文件描述符接回客户端。需要 TTY 时，守护进程还会分配 PTY。

root shell 的 SELinux 上下文是 `u:r:magisk:s0`，一个比普通应用域宽得多的域；Magisk 的补丁策略把这个域设为 permissive。系统其余进程仍处在 enforcing 状态。root 身份不是把整个设备的 SELinux 关掉，它是把当前进程放进一个被允许做更多事情的域。

`su` 请求里还有目标挂载命名空间。`-t <pid>` 会让 root shell 使用该进程的命名空间，`-t 0`（旧的 `-M` 选项完成同一效果）使用 Magisk 的全局命名空间。这解释了一个常见现象：同一个 root shell 中看到的模块文件，可能因为进入的命名空间不同而不同；权限没有变，挂载视图变了。

一个 LSPosed 模块若要访问 root 才能访问的资源，走的就是这条路径：模块代码以目标应用的 uid 发起 `su`，获得 root 与否由 Magisk 的授权规则决定。框架把模块送进进程，不改变进程的 uid。

![一次 su 请求：客户端、magiskd 与 root 子进程](/images/android-xposed-lsposed-magisk/04-magisk-su.webp)

`su` 客户端只负责发请求和转接文件描述符。授权、fork、切换身份和进入 root shell 都发生在 `magiskd` 的 root 子进程里。

## 4. Xposed 的入口：改掉 Zygote 的启动程序

Magisk 在 Android 用户态开始前进入，原版 Xposed 的入口晚一些，在 Java 运行时里：Zygote 启动时要执行的启动类。

### 4.1 被替换的文件

Android 5.0 之后，Xposed 的安装包会把几个对象放进系统：

- `app_process32`、`app_process64` 的 Xposed 版本，以及指向它们的符号链接；
- `/system/framework/XposedBridge.jar`；
- `/system/lib(64)/libxposed_art.so`；
- 修改过的 `libart.so` 及相关库。

`app_process` 是 Zygote 服务的可执行程序。AOSP 的 `app_main.cpp` 解析 `--zygote`，启动 AndroidRuntime，再进入 `ZygoteInit.main`。Xposed 修改后的 `app_process` 会先读 `/system/framework/XposedBridge.jar`，把它加进 `CLASSPATH`，并把启动类从 `ZygoteInit` 换成 `de.robv.android.xposed.XposedBridge`；对非 Zygote 的工具进程，启动类换成 Xposed 的另一个入口。

`XposedBridge.jar` 在运行时启动前进入 `CLASSPATH`，所以 Zygote 和它后续 fork 的 App 都带着 Xposed 的 Java 类。替换 `app_process` 影响的不止 Zygote：其他通过 app_process 启动的工具进程也会进入修改后的启动路径，Xposed 用一个工具入口类把它们接回原本的 `RuntimeInit`。

`libart.so` 也要替换。`libart` 里有 Xposed 增加的 hook 标志、代理入口和分发逻辑；没有这些改动，`XposedBridge` 里的 native hook 方法没有对应实现。`libxposed_art.so` 则是连接 Java 与这层 ART 修改的本地库。

这套安装需要写系统分区，通常以解锁 Bootloader 和 root 为前提。Magisk 后来提供了 systemless Xposed，把同样的文件在启动时挂载进去；它改变的是安装方式，没有改变 Xposed 对 `libart.so` 的依赖。

### 4.2 XposedBridge.main 与模块列表

Xposed 启动时，`XposedBridge.main` 先初始化资源 hook 与本地库，再调用 `XposedInit.loadModules()`，最后调用原始的 `ZygoteInit.main`。加载发生在 Zygote 还没开始 fork 的时候。

模块来自一个文本列表，每个条目是一个 APK 路径。XposedBridge 为每个 APK 建一个父加载器为 boot classpath 的 `PathClassLoader`，读取 `assets/xposed_init` 中的入口类，实例化实现了 `IXposedMod` 的类。Zygote 启动时，实现 `IXposedHookZygoteInit` 的模块会立刻收到 `initZygote`；实现 `IXposedHookLoadPackage` 的模块会把自己的回调加入一个全局集合。

一个模块 APK 的入口信息分布在两个位置：`AndroidManifest.xml` 里的 `xposedminversion` 供安装器判断 API 兼容性，`assets/xposed_init` 里的类名告诉框架先加载哪个类。入口类实现 `IXposedMod` 的子接口，最常见的是 `IXposedHookLoadPackage`。安装与运行是两个时间点：APK 装好后不会自动执行，只有它被加载到某个进程、框架触发回调时，代码才有机会运行。

普通应用进程并不重新执行 `app_process`。它由常驻的 Zygote fork 出来，继承 Zygote 的地址空间，再完成 uid、SELinux 与运行时特化。把模块加载在 Zygote，后面的应用进程就不需要各自启动一遍加载器。Zygisk 选择在 Zygote 启动路径上加载自己的 loader，利用的也是同一个结构。

这个全局集合属于 Zygote。之后 fork 出的应用进程继承已经加载的模块类与回调，不需要重新启动一遍模块。应用的 `handleLoadPackage` 由 Xposed 在 `ActivityThread.handleBindApplication`（或 `system_server` 的启动方法）上的 hook 触发，调用发生在 `Application.onCreate()` 之前。

模块的静态字段在 Zygote 里初始化，fork 后每个应用进程各有一份写时复制的副本。一个应用进程对静态变量的修改不会回写到 Zygote，也不会传播到另一个应用；跨进程共享的只有初始状态。

原版 Xposed 没有按应用勾选的作用域。列表里启用的每一个模块都会进入每一个进程，模块只能自己检查 `lpparam.packageName` 来决定是否工作。启用或禁用一个模块要重启，因为模块列表在 Zygote 启动时就已经读完。

模块代码和 API 类都在 boot class loader 可见的空间里；目标应用的类不在那里。模块需要访问应用自己的类时，要用 `lpparam.classLoader`。这个类加载器边界后来被 LSPosed 保留下来，也带来了相同的 hook 时机问题。

原版 Xposed 还要处理 SELinux 带来的文件访问问题。模块的配置文件和安装器私有目录处在受限上下文里，普通应用进程不能直接读；Xposed 为此实现了 `SELinuxHelper` 与文件访问服务，在不能直接访问时由框架侧代理读取。`XSharedPreferences` 就通过这层服务读模块配置。这类服务同样需要随 Android 版本适配。

![原版 Xposed：替换 app_process 与 libart，在 Zygote 中加载所有模块](/images/android-xposed-lsposed-magisk/05-xposed-boot.webp)

Xposed 没有向 Zygote 注入独立的加载器；Zygote 的启动类本身就是 XposedBridge。模块列表在 Zygote 启动时读完，所有子进程继承同一批模块。

### 4.3 停在 Android 8.1 的原因

方法 hook 的具体过程放在第 7 节讲，这里先说明它为什么把原版 Xposed 锁在了 Android 8.1。

`XposedBridge.hookMethod()` 最终调用 native 的 `hookMethodNative`。在 ART 版本里，这个函数跳到修改过的 `libart`，调用 `ArtMethod::EnableXposedHook`：复制一份 ArtMethod 作为备份，分配 `XposedHookInfo`，把目标方法的 quick 入口指向代理调用处理器，并让 Zygote 里的 `XposedBridge` 成为分发目标。

这套流程依赖 `libart.so` 内部的类布局、函数签名与编译器行为。每个 Android 大版本、每个 SDK、不同厂商的 ART 都存在差异，所以 Xposed 的安装包必须按 SDK 和架构提供不同的 `libart.so`。Android 9 之后，官方没有继续维护这条移植链路。原版 Xposed 的 API 停在 82；模块生态留在这套类名与回调上，由 EdXposed、LSPosed 继续把 API 扩展到 93 并加入新接口。

Xposed 也 hook 资源。它替换 `ResourcesManager` 创建出的 `Resources` 对象，用 `XResources` 子类承载模块的资源替换。这是另一套机制，不依赖上述方法入口；但同样需要对 framework 内部结构做适配。

实现层停在了 Android 8.1，接下来的方案要解决的是：不替换系统里的 `libart.so`，还能不能改方法入口。

## 5. 从 Riru 到 Zygisk：把注入搬到运行时

原版之后，社区里出现过两条线：一条沿用 Xposed API，换掉系统文件替换式安装；另一条由 Magisk 提供通用的原生注入层。两条线在 LSPosed 汇合。

把注入层与 hook 引擎拆开之后，两者可以各自演进：注入层只关心怎样把共享库送进目标进程，hook 引擎只关心怎样改 ArtMethod，Xposed API 兼容层夹在中间。后来几个项目名基本都能放进这个三分法。

### 5.1 Riru 的 native bridge 入口

Riru 的定位只有注入。它的 README 写得很直接：只做一件事，注入 Zygote，让模块的代码能跑在应用或 `system_server` 里。

早期 Riru 替换 Zygote 会加载的 `libmemtrack`；从 v22.0 起改用 `ro.dalvik.vm.native.bridge`。AndroidRuntime 会把这个属性指向的共享库当作 native bridge 加载；Riru 借这个系统加载点进入 Zygote，然后 hook `jniRegisterNativeMethods`，替换 `Zygote.nativeForkAndSpecialize` 和 `nativeForkSystemServer`，在每次 fork 时调用模块的 pre/post 回调。

`libmemtrack` 本来由系统其他组件使用，替换它容易引入难以归类的兼容问题；native bridge 只依赖运行时启动时的一次库加载，侵入面更小。`ro.dalvik.vm.native.bridge` 原本用于 ABI 转译等场景，不是为 root 或 hook 设计的。它的价值在于系统会自动加载并卸载属性指定的库，不需要改 `app_process` 或 `libart.so`。Zygisk 后来也走了这个入口；Riru 的 README 已标注弃用，要求迁移到 Zygisk。

Riru 不负责 Java 方法 hook。它把 loader 放进 Zygote，仅此而已。EdXposed 与 LSPosed 在它上面各自选择 hook 引擎。

### 5.2 EdXposed 与运行时 hook 引擎

EdXposed 最初面向 Android 9，基于 Riru 提供与原版 Xposed 一致的 API。它的 API 级别是 93，兼容 82 的模块；支持 Android 8.0 到 11，hook 引擎用 YAHFA 或 SandHook。

YAHFA 与 SandHook 都是对 ART 方法入口和 ArtMethod 做修改的运行时 hook 框架。它们不需要替换 `libart.so`，但要处理不同 Android 版本里 ArtMethod 的布局、JIT、去优化与 class linker 行为。这些差异直接转化为兼容性问题：同一模块在不同 ROM 上的表现会变。

EdXposed 与 LSPosed 都不需要替换系统分区里的 `libart.so`，所以能在 Android 9 上工作；代价是注入层、hook 引擎与 Xposed API 兼容层要一起适配每个 Android 版本。

LSPosed 的 README 把 EdXposed 列为 fork 来源，也把 SandHook、YAHFA 标为旧引擎。新项目换了 LSPlant，后续版本把注入入口主要放在 Zygisk 上；1.9.x 仍保留 Riru flavor。

### 5.3 Zygisk 的结构

Zygisk 在 Magisk v24.0 引入，是 Magisk 自己的原生注入 API。它和 Riru 的相似之处是都从 Zygote 进入，差别在于 Zygisk 不只是 loader：它定义了模块生命周期、ABI 适配的 companion、JNI 与 PLT hook 接口，并把它纳入 Magisk 的模块体系。

以 Magisk 31.1 的代码为准，Zygisk 的路径大致如下：

1. `magiskd` 把 `libzygisk.so` 放进模块挂载树中的系统库目录，并把 `ro.dalvik.vm.native.bridge` 设为 `libzygisk.so`；原来的值非空时会接在后面。
2. Zygote 启动时，AndroidRuntime 按这个属性加载 native bridge，进入 `libzygisk.so` 的 `NativeBridgeItf`。Zygisk 借机 hook `dlclose`、`strdup` 等 PLT 函数，并替换 Zygote 的 JNI 方法。
3. `nativeForkAndSpecialize`、`nativeForkSystemServer` 等入口被换成 Zygisk 的包装。包装函数先自己 fork，子进程里才加载模块库，调用 `onLoad` 与 `pre*Specialize`；随后执行原来的特化流程，再调用 `post*Specialize`。
4. 模块需要 root 时，通过 `connectCompanion()` 连接每个 ABI 对应的 `zygiskd`；后者由 `magiskd` 以 root 身份启动。
5. 模块可以替换 JNI 原生方法表、注册 PLT hook，也可以在 `post*Specialize` 时请求 dlclose 自己。Zygisk 不提供 Java 方法的 before/after 回调。

第 3 步决定了模块代码运行在哪个进程、哪个权限阶段。模块代码运行在被 fork 出来的子进程里：先于沙箱执行 pre 回调，再在沙箱内执行 post 回调。Zygote 主循环和尚未 fork 的父进程都不会执行这些模块代码。

fork 之后才加载第三方代码，让模块代码与 Zygote 主线程的状态隔开。`pre*Specialize` 运行在子进程的特化前，拥有 Zygote 的权限；`post*Specialize` 已经被 uid、SELinux 域与 seccomp 约束。`AppSpecializeArgs` 里的 uid、gid、gids、nice_name 等字段是引用，pre 阶段可以读取和覆盖；post 阶段拿到的是只读参数，只能观察。

模块 API 的边界也在这里。`hookJniNativeMethods` 接收 `JNINativeMethod` 数组，替换的是 JNI 方法表里的函数指针，并返回旧指针；`pltHookRegister` / `pltHookCommit` 替换的是动态库的 PLT 解析结果。两者都要求模块知道目标类或目标 ELF 里的符号。按类名、方法名与参数类型查找并 hook Java 方法，是 Xposed API 与 LSPosed 提供的便利，不来自 Zygisk。

`connectCompanion()` 与 `getModuleDir()` 只在 pre 阶段可用，因为那时进程仍有 Zygote 的 SELinux 权限；post 阶段已经进入应用域，SELinux 会阻止新建连接。模块若需要 root，要在 pre 阶段建立连接并把返回的文件描述符保留下来，或让 companion 完成工作。`setOption(FORCE_DENYLIST_UNMOUNT)` 也只能在 pre 阶段设置。

Zygisk 的模块格式是一个 Magisk 模块目录，带 `zygisk/<abi>.so`。DenyList 的强制状态会让匹配进程不加载 Zygisk 模块；`magiskd` 还会在 Zygisk 失败时写 unloaded 标记。API v5 要求 Magisk 27.0 以上，README 承诺向后兼容：新 Magisk 可以加载用旧 API 编译的模块。

Zygisk API 的后向兼容承诺覆盖模块二进制；Zygisk 自己的注入方式在 Magisk 版本间改过多次。更新日志里有 v26 的 loader 库方案、v27 的新代码注入机制；模块开发者依赖的是回调接口，不是这些内部路径。

Zygisk 也可以不用 Magisk 内置实现。Zygisk Next 为 KernelSU 等管理器提供独立的 Zygisk 层，NeoZygisk 用 ptrace 实现同一套 API。它们的注入细节不同，模块看到的 API 相同。

![注入底座与 hook 引擎的位置](/images/android-xposed-lsposed-magisk/06-injection-lineage.webp)

原版 Xposed 把文件和 ART 一起替换；EdXposed 借 Riru 进入 Zygote，LSPosed 先支持 Riru、后来转向 Zygisk；Zygisk 把注入层做成了 Magisk 的标准接口。

## 6. LSPosed：先决定谁被注入，再决定 hook 什么

在原版 Xposed 之后，Xposed API 的现代实现主要是 LSPosed。它从 EdXposed 的代码出发，改用 LSPlant 作为 ART hook 引擎；更明显的变化发生在进程边界上：模块不再随 Zygote 进入所有应用。

### 6.1 作用域

LSPosed 的守护进程里有一张模块表与一张作用域表。作用域记录的是“某个模块要进入哪个应用包的哪个用户”。每次应用进程从 Zygote fork 出来，LSPosed 的原生加载器先问守护进程这个进程是否在作用域里、应该加载哪些模块。结果为空，就不往这个进程里送 Java 框架和模块。

守护进程按进程名、uid 等信息查询缓存的作用域表。1.9.x 的 `ConfigManager.shouldSkipProcess` 在没有缓存条目时直接跳过该进程；模块启用状态与作用域共同决定进程能拿到哪些模块。这条判断发生在应用代码运行之前，也发生在 `Application.onCreate()` 之前。

这样做的直接收益是减少不必要的代码与副作用。原版 Xposed 把全部模块放进 Zygote，每个模块的类、静态状态与回调都要在每个进程里存在；LSPosed 让没被勾选的应用进程看不到模块。

作用域不是权限沙箱。一个模块被勾进购物应用后，它在购物应用的进程里运行，拥有该应用的 uid 与 SELinux 域；它能读的是购物应用能读的数据。把模块勾进“系统”则意味着进入 `system_server`，能碰到的是系统服务，影响范围完全不同。

作用域改变之后，目标应用要重新启动进程才生效。LSPosed 通常在模块变更后要求强制停止应用；涉及系统作用域或框架自身更新时，需要重启。原版 Xposed 则连单个模块的启用也要重启 Zygote，因为模块集合在启动时固定。

### 6.2 四个角色与启动路径

以公开的 1.9.x 代码为例，LSPosed 的运行时由四个角色组成：

- `lspd` 守护进程：Magisk 模块的启动脚本以 root 执行 `app_process ... org.lsposed.lspd.Main`；它持有配置数据库、模块 APK 列表与 Binder 服务。
- 管理器 App：配置前端，通过 Binder 与 `lspd` 通信。
- Zygisk 或 Riru 原生加载器：在整个进程特化路径上注册 pre/post；Riru 版本在 1.9.x 中仍有，后续分支主要用 Zygisk。
- 目标进程里的 Java 层：LSPDex、LSPlant、XposedBridge API 与按作用域载入的模块。

`post-fs-data.sh` 与 `service.sh` 都会尝试启动守护进程，后者在早先脚本被其他模块阻塞时提供重试。守护进程通过 `app_process` 运行独立的 Java 程序，启动早于多数应用进程；管理器 App 不必常驻，也不参与每次 fork。

目标进程从守护进程拿到的不只是模块路径，还有配置、混淆映射和预先准备好的 DEX。模块 APK 的 DEX 由守护进程读取并放进共享内存，目标进程加载时不必直接走文件路径；LSPDex 则用 `InMemoryDexClassLoader` 载入。这样模块的代码可以在不修改目标 APK、不把框架类写进系统分区的情况下出现在内存里。

一次应用启动的流程是：

1. Zygote fork 出子进程；LSPosed 的 Zygisk 模块在 `preAppSpecialize` 判断是否跳过（隔离进程、child zygote 等会被跳过）。
2. 特化完成后的 `postAppSpecialize` 里，原生加载器请求守护进程的 Binder 服务，取回 LSPDex、混淆映射与模块信息；不在作用域里的进程到此结束。
3. 原生加载器在进程内初始化 LSPlant，并安装一组启动 hook：`ZygoteInit.handleSystemServerProcess`、`DexFile` 的 open 方法、`LoadedApk` 的构造与 `createOrUpdateClassLoaderLocked`、`ActivityThread.attach` 等。
4. 当 `LoadedApk` 与类加载器准备好时，LSPosed 为作用域内的模块加载 DEX、建立类加载器，并把 `handleLoadPackage` 派发给模块。这个过程发生在 `Application.onCreate()` 之前。
5. 如果目标是 `system_server`，走 `postServerSpecialize`；`ZygoteInit.handleSystemServerProcess` 被 hook，等 `SystemServer.startBootstrapServices` 开始时派发“系统”作用域的模块。

这些代码都在内存里。目标应用的 APK 没有被改写，系统的 `app_process` 与 `libart.so` 也没有被替换；LSPosed 自己作为 Magisk 模块安装，管理器只负责改配置。

`system_server` 路径与传统应用路径共享 LSPlant 与 XposedBridge API，但启动时机不同。它没有 `Application.onCreate`，系统框架类由 boot classpath 与 system_server 的类加载器加载，所以 LSPosed 选择在系统服务启动前回调。

![LSPosed：守护进程、Zygisk 加载器与目标进程里的 Java 层](/images/android-xposed-lsposed-magisk/07-lsposed.webp)

`lspd` 以 root 运行，但它本身不进入目标应用；进入进程的是 Zygisk 模块送来的 LSPDex 与 LSPlant。模块 DEX 只在作用域命中后加载。

### 6.3 模块加载与类加载器

LSPosed 认两种模块入口。旧格式是 `assets/xposed_init`，类实现 `IXposedHookLoadPackage`；新格式是 `META-INF/xposed/java_init.list`，类继承 `io.github.libxposed.api.XposedModule`。公开的 2024 年初源码同时保留两条路径，旧模块不需要修改就能加载。

新接口里，hooker 类用 `@XposedHooker` 标记，before 与 after 分别用 `@BeforeInvocation` 和 `@AfterInvocation` 标注，模块通过构造器拿到 `XposedInterface`；旧接口的 `XC_MethodHook` 回调由 `LSPosedBridge` 兼容。两条路径最终进入同一个 `HookBridge` 与 LSPlant。

API 93 的一个代表是新版 XSharedPreferences。模块把 `xposedminversion` 设为 93 以上并声明 `xposedsharedprefs` 后，LSPosed 会重定向它的首选项目录，避免直接读取其他应用的私有文件。API 82 的模块沿用旧路径；两套偏好设置机制由模块 `AndroidManifest.xml` 里的版本号与 meta-data 决定。

类加载器是模块失败的高发处。LSPosed 为模块建立独立的 `LspModuleClassLoader`，并检查模块加载到的 API 类是否与框架加载的是同一个类。如果模块把 `de.robv.android.xposed.*` 一并打包，会出现两份 `XposedBridge`，框架会拒绝加载并写日志。这个问题在 LSPosed、EdXposed 与原版 Xposed 上都会出现，因为 API 类必须由框架提供。

模块拿到的是自己的类加载器，目标应用的类要通过 `lpparam.classLoader` 访问。`handleLoadPackage` 触发得早，目标应用里要 hook 的类往往还没加载；模块需要在类加载器上预置 hook，或等到更晚的生命周期再安装。

`LoadPackageParam` 提供 packageName、processName、classLoader、appInfo 与 `isFirstApplication` 等字段。一个应用可以有多个进程，每个进程单独 fork、单独加载模块 DEX；同一个模块在各进程里各有一份类加载器和静态字段，静态变量不会跨进程共享。需要共享状态时，模块通常使用文件、ContentProvider、Binder 服务或 LSPosed 的远程偏好设置。

资源 hook 也保留了下来。LSPosed hook `ResourcesManager` 的资源创建方法，在 `Resources` 创建后把它替换为 `XResources` 子类，再触发 `IXposedHookInitPackageResources`。这部分代码和原版 Xposed 思路相同，只是适配了新的 framework 结构。

`handleLoadPackage` 之前，模块代码已经通过 LSPosed 的类加载器进入进程；此后模块的 before/after 回调都在目标应用的线程上执行。框架不另起线程，也不改变调用线程的权限。

## 7. 方法入口：LSPlant 与未修改的 ART

LSPosed 的 Zygisk 层解决的是“代码怎样进入进程”，Java 方法替换由 LSPlant 完成。与原版 Xposed 相比，LSPlant 面对的是未经修改的 `libart.so`；它要在运行时找出 ART 的内部函数与数据结构，并在所有线程暂停的窗口里改写入口。

### 7.1 ArtMethod 与入口点

在 ART 里，一个 Java 方法对应一个 `ArtMethod`。对象里有声明类、访问标志、Dex 方法索引，以及若干指针：Dex 缓存、JNI 数据、快速编译代码入口、解释器入口。不同 Android 版本字段布局会变，但调用语义很稳定：调用者通过这个 ArtMethod 找到当前有效的入口，然后跳过去执行。

入口可能指向 AOT 编译好的机器码，也可能指向解释器桥或通用 JNI 跳板。JIT 编译、AOT 内联、去优化都会改变实际执行的路径。这些变化是 ART hook 难点的主要来源。

不管引擎怎么实现，都要先保存原方法的状态，再让新调用落到引擎自己的代码上，并且能在回调要求时执行原方法。所以几乎每个 Java hook 方案都有一个备份方法。

### 7.2 原版 Xposed 与 LSPlant 的两种做法

原版 Xposed 把 hook 能力编进了 `libart.so`。`EnableXposedHook` 在类加载器的分配区里复制一份 ArtMethod 作为备份，创建 `XposedHookInfo` 保存备份方法、反射对象和模块附加信息；随后把目标的 JNI 入口指向这份信息，把 quick 入口指向代理调用处理器，清除 code item，调整访问标志。调用者缓存与已编译代码被置为失效，正在执行的栈帧被替换成备份方法。

调用目标方法时，ART 进入代理入口，由 `entrypoint_utils` 调到 `XposedBridge.handleHookedMethod`。后者按顺序执行模块回调，在需要时通过备份方法调用原实现。同一方法的多个 Xposed API 回调共用同一个回调集合，按优先级排序。

LSPlant 不替换磁盘上的 `libart`。它启动时在进程内解析 `libart` 的符号，取得 ART 内部函数的地址，再安装自己的 inline hook（LSPosed 传入的底层 inline hooker 是 Dobby）。它要处理的是 JIT、类链接器、instrumentation、内部 JNI id 管理和去优化路径；只改入口点不够，还要让这些子系统在方法被替换之后继续正常工作。

这些内部 hook 服务于 LSPlant 自身，模块开发者不会直接调用它们。方法入口被替换之后，类链接器缓存、JIT code cache 的代码移动、调试与去优化回调都可能继续引用旧地址；LSPlant 要在这些路径上更新或失效旧入口。原版 Xposed 把同类逻辑直接写进 `libart`；LSPlant 把它们放在运行时 hook 里。

`Hook()` 会为目标方法生成一个运行时的 DEX 类，里面有一个同签名的 hook 方法、一个备份方法和一个存 hooker 对象的静态字段。`DoHook` 暂停所有线程，把目标 ArtMethod 复制到备份，生成一个可执行的 trampoline，让目标入口跳到 hook 方法；目标被标记为不可再编译，hook 关系记录在 LSPlant 的表里。hook 方法最终进入 `LSPosedBridge`，由它合并新旧 API 的回调、调用备份方法并处理返回值与异常。

原版 Xposed 的备份与分发逻辑依赖自定义的 ART 标志；LSPlant 的备份与 trampoline 依赖运行时发现的符号与偏移。前者把适配成本放在刷机包里，后者放在库的启动探测与 inline hook 里。

![ArtMethod 入口点：原版 Xposed 与 LSPlant 的分发路径](/images/android-xposed-lsposed-magisk/08-art-hook.webp)

两个方案都保留备份方法，但入口的写法不同：原版 Xposed 把 ART 改成认得自己的 hook，LSPlant 在未修改的 ART 上放一个 trampoline。已经内联到调用者里的调用不受改入口的影响。

### 7.3 hook 不生效的常见原因

源码里写着 hook，日志里没有回调，常见原因有几类。

- 方法已被内联。AOT/JIT 把短方法编进调用者，改被调方法的入口不会影响已经生成的机器码。
- 类加载顺序。`findAndHookMethod` 需要类与类加载器；目标类还没出现时会抛 `ClassNotFoundError`，或者 hook 到了另一个类加载器里的同名类。
- 方法签名不匹配、R8 改名、接口或抽象方法。Xposed API 不能直接 hook 抽象方法或接口方法；签名必须与运行时一致。
- 模块类加载器冲突。模块自带 Xposed API 类会导致两份类。
- 资源 ID 或厂商定制造成的差异。

LSPlant 提供 `Deoptimize`，LSPosed 还内置了一份预计算的调用者列表（`InlinedMethodCallers`），在启动阶段对已知的 boot image 方法做去优化。它们覆盖的是常见 framework 路径，不解决任意应用代码的内联。对于应用侧，最可靠的做法仍是尽早 hook，把 hook 放在方法第一次执行之前。

回调的执行语义直接影响模块写法。`beforeHookedMethod` 可以设置返回值并跳过原方法；跳过后，该回调之后的 before 与对应 after 不再执行。`afterHookedMethod` 逆序执行，能观察结果或把它替换掉。模块回调抛出的异常会被框架记录，并恢复调用前的状态；这不是 Java 的 try/catch 语义，模块不能依赖异常传播来改变被 hook 方法的行为。

多个模块 hook 同一方法时，LSPlant/LSPosed 只有一份底层 hook，回调在 Java 层排队；原版 Xposed 也一样。新加的模块不会覆盖前一个模块，除非模块使用 `XC_MethodReplacement` 提前返回，从而跳过后续回调。

安装 hook 时暂停所有线程，解决的是修改入口瞬间的可见性。进入回调之后，多个线程仍可能并发执行同一个被 hook 方法，回调和原方法也都在调用线程上。模块里的锁、缓存、`ThreadLocal` 与懒初始化要按多线程处理。把高频方法 hook 成一个全局锁，会把原本很短的调用变成锁竞争点。这个代价与 Xposed API 无关，是运行时 hook 本身带来的。

Xposed API 还把参数放在 `Object[]` 中传给回调，基本类型需要装箱；在被高频调用的方法上，这部分分配与分发也会计入开销。模块把一个每次点击都执行的方法替换成回调链之后，调用次数越多，成本越容易从 logcat 之外的地方体现出来。

对 native 方法，处理路径不同。有的调用通过 JNI 注册，有的由 native 代码直接跳转，修改 Java 方法入口未必能截住。Zygisk 的 `hookJniNativeMethods` 改的是 JNI 方法表，PLT hook 改的是动态库的函数绑定，两者与 LSPlant 的 Java 方法 hook 不在同一层。

## 8. 把框架放回一次启动里

把前面几节串起来，一次应用启动里会出现四个改写点：启动镜像里的 init、Zygote 里的 native bridge、fork 后的 LSPosed 加载器、LoadedApk 后的模块回调。每个点属于不同的实现层，也都是独立可替换的。

### 8.1 一次典型的时间线

![一个应用进程的生成与 hook 时机](/images/android-xposed-lsposed-magisk/09-process-timeline.webp)

Zygisk 在 Zygote 里完成引导；fork 之后，模块在子进程中加载，pre 发生在沙箱之前，post 发生在沙箱之后。LSPosed 的 Java 框架在 post 阶段进入，模块回调则等到 LoadedApk 与类加载器存在之后。

图里画的是一条典型的 Zygisk + LSPosed 路径。原版 Xposed 在 fork 之前已经加载完模块，所以不会出现在这个时间线的第 2 到第 4 步；它把成本放在了 boot classpath 和 `libart` 上。

把这条路径拆成权限看更清楚。Zygisk 的 pre 回调在子进程里、特化前执行，此时能改 uid/gid 与补充组，也还能连接 root companion；post 回调在 setuid、SELinux 切换与 seccomp 之后执行，能做的只有目标应用能做的事。LSPosed 把自己的 Java 层加载放在 post，是因为它需要在目标应用的上下文中建立 LSPlant 与类加载器，而这时的权限已经收紧。

这个时间线也说明了为什么强制停止能生效：作用域与模块列表是在每次 fork 后查询的，新进程看到新配置；已经在运行的应用进程不会重新进入第 2 步。

### 8.2 四种实现的位置

表：四种实现的位置、身份与生效方式

| 项目 | 入口 | 运行身份 | 作用范围 | 生效方式 |
|---|---|---|---|---|
| 原版 Xposed | 替换 `app_process` 与 `libart` | 框架在 Zygote，模块代码随应用进程 | 所有进程，无作用域 | 修改模块后重启 |
| LSPosed | Zygisk 或 Riru 注入，LSPlant 做 hook | 原生层在 Zygote；Java 层在目标应用 | 按模块、应用包与用户 | 强停目标应用，系统作用域需重启 |
| Magisk 模块 | `magiskd` 执行脚本、挂载文件 | root | 系统范围的文件、属性与脚本 | 重启后重新挂载 |
| Zygisk 模块 | Zygote 回调与原生库 | pre 为 Zygote 特权，post 为目标应用沙箱 | 每个匹配进程，可被 DenyList 跳过 | 重启后重新加载 |

从表里能看出，Zygisk 是 Magisk 与 LSPosed 之间的接口，不是 Xposed API 的实现层。

这张表只列了框架本身，不列模块。模块继承宿主进程的权限，而不是独立的一列；模块的 API 版本也不决定它会被系统允许做什么。把框架的注入位置、模块的运行身份和模块能用的权限混在一起，会得出“LSPosed 模块都是 root”或“Magisk 模块一定能 hook Java”这类错误结论。

这四个实现也不是替代关系。Magisk 模块可以在没有 Zygisk 的情况下运行文件修改；Zygisk 可以在没有 LSPosed 的情况下单独注入原生模块；LSPosed 可以在没有任何 Xposed 模块的情况下提供作用域与 API；Xposed 模块本身只是一段需要被加载的 Java 代码。安装链条把它们串起来，是因为它们解决的问题不同。

Xposed API 兼容与 Android 版本兼容需要分开看。前者由 `de.robv.android.xposed` 的类签名定义，后者由注入层与 LSPlant 对 ART 的适配决定。一个模块声明支持 API 82，并不意味着它在 Android 16 上能加载；一个框架支持 Android 16，也不意味着每个老模块都能工作。

root 管理器也不是只有 Magisk。KernelSU 与 APatch 通过内核层获得 root，它们不提供 Zygisk；独立实现的 Zygisk Next 或 NeoZygisk 可以把同一套 Zygisk API 提供给这些管理器。LSPosed 的社区分支同样能在这些环境里运行。这些环境之间的模块兼容性来自共同实现的 Zygisk API，Xposed API 则由 LSPosed 及其分支提供；注入实现各不相同。

### 8.3 六个不同的状态

一个模块“看起来装好了”，可能停在六个不同状态中的任意一个。

1. 模块 APK 已安装，PackageManager 能看到它。
2. 它在 LSPosed 里被启用，作用域包含目标应用与用户。
3. 目标进程 fork 后，LSPosed 原生加载器决定给它注入，并载入 LSPDex。
4. 目标应用的 `LoadedApk` 创建，模块 DEX 被装入类加载器，入口类被实例化。
5. `handleLoadPackage` 被调用，模块执行 `hookMethod`，hook 注册成功。
6. 目标方法被调用，回调实际运行。

第 1 步失败是安装或识别问题；第 2 步失败是作用域没有生效，或者目标应用没有重启进程；第 3 步可能被隔离进程规则跳过；第 4 步常见于模块自带 Xposed API 类或类加载器冲突；第 5 步常见于目标类尚未加载、签名不匹配或方法找不到；第 6 步常见于方法已被内联、hook 安装太晚，或者执行路径没有经过该 ArtMethod。把这六步分开，可以避免一种常见的误判：在作用域里反复开关，却从来没有走到第 5 步。

## 9. 代价与边界

这些机制都不是免费的。越靠近 ART 与 Zygote，改动越能覆盖所有应用，也越容易在系统升级或 ROM 差异上失败；越靠近应用进程，作用范围越小，框架需要注入的组件越多。

### 9.1 版本与维护

原版 Xposed 的停更说明了最极端的一种版本成本：需要修改 `libart` 的注入方式，维护量随 Android 版本与厂商定制增长。后来的 Riru、Zygisk 把系统改动缩小到加载器层面，但 ArtMethod 的结构、JIT 行为、SELinux 策略与 dynamic partition 启动流程仍会改变。

截至 2026 年 12 月，各项目的公开状态并不一致。LSPosed 公开仓库的最后提交停在 2024 年 1 月，GitHub 上的最后一个 release 是 2023 年 10 月的 1.9.2，支持 Android 8.1 到 14；社区分支 Vector 声明支持 8.1 到 17 Beta。LSPlant 的 master 声明支持 Android 5.0 到 17。Magisk 在 31.0 让 Zygisk 支持 Android 17；31.1 的最低 Android 版本是 7.0。Riru 已弃用。

这张时间表意味着：一个修复了 Android 17 的 Zygisk 构建，并不自动把 LSPosed 1.9.2 带到 Android 17；同样，一个支持到 Android 17 的 Vector 分支，也不会改变原版 Xposed 停更的事实。选择框架时要把外壳、版本分支与 ART hook 库分开看。

SELinux 策略的二进制格式与 Zygisk 的加载条件也会随系统更新变化，Magisk 30.7 为 Android 16 QPR2 做过适配，31.0 又补上 Android 17。使用 16 KB 页的设备还要求原生模块按 16 KB 对齐；Magisk v28 加入了对 16 KB 页的支持，但第三方 Zygisk 模块如果仍按 4 KB 页假设构建，加载或分配可执行内存时可能失败。

使用 Zygisk API 的模块同样受影响。API v5 承诺向后兼容，指的是模块二进制能被新 Magisk 加载；模块所 hook 的 ART 内部结构、framework 方法和系统服务仍可能随 Android 更新变化。

### 9.2 信任边界

Magisk 把 root 模块视为可信代码。一个模块可以在 `post-fs-data` 改文件、改属性、写开机脚本；可以在任何进程发 `su` 请求。挂载可逆不限制这些行为造成的后果，因为脚本执行后的结果可能已经写到 `/data` 的别处。

Zygisk 默认把模块代码放进每个匹配进程。一个 Zygisk 模块的 `pre*Specialize` 还没有被应用沙箱约束，`post*Specialize` 已经在应用里；需要 root 时它还拥有 companion 通道。这是很大的信任面。

LSPosed 的作用域减少了进入的应用数量，但被勾中的应用里，模块拥有该应用的权限；系统作用域的模块拥有 `system_server` 的权限。选择作用域时，影响范围是“该应用或系统能看到什么”，不是“模块只允许改这一点”。

Zygisk 的 pre 回调能修改 `AppSpecializeArgs`，这本身就是一种高权限能力。一个恶意 Zygisk 模块可以在目标应用降权前改 uid、gid 或补充组，也可以借 companion 让 root 进程替它做事。它的信任要求比“只 hook 一个方法”高得多，普通用户很难从模块页面上判断这一点。

模块仓库的审核、APK 签名和社区声誉能减少风险，但它们不是沙箱。Xposed API 没有类似 Android 运行时权限的机制，模块在被注入的进程里能做什么，取决于进程本身的权限。

### 9.3 检测

Magisk 的痕迹分布在启动镜像、Bootloader 状态、SELinux 策略、挂载、su 套接字、属性与模块包名。DenyList 只处理其中一部分，应用还能从系统 API 与内核接口看到其他部分。MagiskHide 已经被移除，31.1 又移除了应用重打包，Magisk 不再自带完整的隐藏方案。

Xposed/LSPosed 的方法改动在内存里，重启就消失，但并非不可观察。被 hook 的 ArtMethod 入口与调用行为、栈帧、类加载器、内存映射中的框架库、模块包名与管理器通道都可能留下差异。一个只改 Java 方法入口的模块，和它是否能在目标进程里隐藏自身，是两个问题。

应用进程内的检查也有局限。应用读到的类、方法、栈帧与资源都在同一套运行时里，可能正被同一个 hook 改写；风控如果只依赖进程内的自检，就很难对抗一个愿意改这些自检结果的模块。这也是完整性判断会结合设备启动状态、安装来源与硬件支持的密钥认证的原因。

Play Integrity、硬件支持的密钥认证、银行与支付应用的完整性检查并不只检查 root。验证启动状态、设备是否解锁、应用签名与系统属性都可能是判断依据。本文不讨论规避这些检查的方法；只从原理上说明，内存 hook 的可逆性与设备完整性是两条不同的线。

### 9.4 性能与恢复

每次进入被 hook 的方法都会多经过一层 trampoline 与回调和返回值处理；hook 的方法越多，调用越频繁，开销越明显。去优化会把已编译方法退回解释执行，可能拖慢应用启动与热点路径。作用域能把模块限制在少数进程，减少需要加载的模块数量，但不能消除被 hook 方法自身的开销。

稳定性问题通常出现在两类位置：Zygote 与 `system_server`。Zygote 里的原生加载器或 PLT hook 失败会让所有 fork 失败；`system_server` 的 hook 崩溃会拖垮整个系统。模块的异常本应被框架捕获，但 native 层崩溃和框架调用的副作用不会被 Java 的 try/catch 兜住。

Magisk 的安全模式以两次启动失败为条件。它救得了开机循环，救不了某个应用在启动后崩溃；后者需要禁用对应模块或作用域。LSPosed 修改模块后强制停止目标应用，是为了让新进程按新作用域重新加载；对已运行的进程，旧模块仍留在内存里。

最后是恢复路径。原版 Xposed 的方法改动和 LSPosed 的注入都在内存里，重启后消失；Magisk 的挂载与启动镜像修改则要禁用模块、重刷启动镜像或恢复原厂镜像才会消失。理解哪些改动是临时的、哪些是持久的，比记住某个模块的开关更重要。

## 10. 尾声

回到开头那台手机。启用一个 LSPosed 模块后，发生变化的是购物应用进程里的几个 ArtMethod 入口，以及这个进程里多出来的 LSPlant、XposedBridge 与模块类加载器。Zygote 与系统的其他进程不需要知道这次勾选，除非作用域里包含它们。Magisk 在这之前让启动镜像、root 守护进程与挂载视图就位，Zygisk 在 Zygote 的特化路径上留下了一个可编程的入口。

把这些改动放回它们各自发生的进程、时间和权限，Xposed、LSPosed、Magisk 与 Zygisk 就不再是同一类“root 框架”。哪些模块会被加载，回调什么时候触发，强制停止解决了哪一段，哪些 hook 不会生效，这些问题都能从同一套结构里得到解释。

## 附：版本速查

表：各组件的支持范围与状态

| 组件 | 范围或状态 | 说明 |
|---|---|---|
| 原版 Xposed | Android 5.0–8.1（API 21–27） | 替换 `app_process` 与 `libart.so`；模块 API 82；官方支持停在 8.1 |
| Riru | Android 6.0+；已弃用 | 注入 Zygote；v22 起使用 native bridge |
| EdXposed | Android 8.0–11 | Riru 加 YAHFA 或 SandHook；API 82 与 93；README 自述；最后提交 2021-03 |
| LSPosed 1.9.2 | Android 8.1–14 | Riru 或 Zygisk；API 82、93 与 libxposed；公开仓库 2024-01 后无新提交 |
| Vector | Android 8.1–17 Beta | 社区分支；依赖 Zygisk |
| LSPlant | Android 5.0–17（API 21–37） | 2026-12 的 master 状态；Java hook 与 deoptimize |
| Magisk 31.1 | Android 7.0+ | Zygisk 在 31.0 支持 Android 17；31.1 移除应用重打包与运行时 su 提示 |
| Zygisk API | v5，最低 Magisk 27.0 | 向后兼容；原生 pre/post、JNI 与 PLT hook |
| Zygisk 独立实现 | Zygisk Next、NeoZygisk | 面向 KernelSU、APatch 等；NeoZygisk 用 ptrace |

## 参考资料

**Xposed 与 EdXposed**

- [rovo89/Xposed：原生部分](https://github.com/rovo89/Xposed)：`app_main.cpp`、`xposed.cpp`、`libxposed_art.cpp`。
- [rovo89/XposedBridge](https://github.com/rovo89/XposedBridge)：`XposedBridge.java`、`XposedInit.java` 与模块入口约定。
- [rovo89/android_art](https://github.com/rovo89/android_art)：`runtime/art_method.cc`、`runtime/entrypoints/entrypoint_utils.cc` 里的 `EnableXposedHook` 与回调分发。
- [Xposed Framework API](https://api.xposed.info/)：`IXposedHookLoadPackage`、`XposedBridge` 等模块入口方法及其 API level 标注。
- [XDA：Xposed Framework for Android Lollipop is Here!](https://www.xda-developers.com/xposed-framework-for-android-lollipop-is-here/)：Android 5.0 安装包包含 `app_process`、`libxposed_art.so`、修改过的 `libart.so` 与 `XposedBridge.jar`。
- [ElderDrivers/EdXposed](https://github.com/ElderDrivers/EdXposed)：支持范围、Riru 依赖与 YAHFA/SandHook。
- [RikkaApps/Riru](https://github.com/RikkaApps/Riru)：注入 zygote 的两种历史做法、native bridge 与弃用说明。

**Zygisk 与 Magisk**

- [Magisk：Internal Details](https://topjohnwu.github.io/Magisk/details.html)：启动流程、SELinux 策略、`/data/adb`、resetprop 与 Zygisk。
- [Magisk：Developer Guides](https://topjohnwu.github.io/Magisk/guides.html)：模块目录、脚本、systemless 挂载与 `overlay.d`。
- [Magisk：Installation](https://topjohnwu.github.io/Magisk/install.html)：Bootloader 解锁、vbmeta 与启动镜像修补的前提。
- [Magisk：Changelog](https://topjohnwu.github.io/Magisk/changes.html)：v24.0、v26、v27、v28、v30、v31 的功能与支持范围变化。
- [Magisk v31.1 源码](https://github.com/topjohnwu/Magisk/tree/v31.1)：`native/src/core/module.rs`、`native/src/core/zygisk/daemon.rs`、`native/src/core/zygisk/hook.cpp`、`native/src/core/su/daemon.rs`、`native/src/core/bootstages.rs`。
- [Zygisk 模块样例](https://github.com/topjohnwu/zygisk-module-sample)：`zygisk.hpp` 里的生命周期、回调与 API v5。
- [Zygisk Next](https://github.com/Dr-TSNG/ZygiskNext)：面向 KernelSU 等环境的独立 Zygisk 实现。
- [NeoZygisk](https://github.com/JingMatrix/NeoZygisk)：用 ptrace 实现 Zygisk API 的独立注入层。

**LSPosed 与 LSPlant**

- [LSPosed](https://github.com/LSPosed/LSPosed)：1.9.x 的 README、`magisk-loader`、`core` 与 `daemon` 源码。
- [LSPosed Wiki：New XSharedPreferences](https://github.com/LSPosed/LSPosed/wiki/New-XSharedPreferences)：API 93 与 `xposedminversion` 的关系。
- [LSPosed v1.9.2](https://github.com/LSPosed/LSPosed/releases/tag/v1.9.2)：最后一个公开的 GitHub release。
- [LSPosed 公开仓库的最后一个提交](https://github.com/LSPosed/LSPosed/commit/df74d83eb03a44cc6ad268841ac2ada28d077c77)：2024-01-07。
- [LSPlant](https://github.com/LSPosed/LSPlant)：支持范围、`Hook` / `UnHook` / `Deoptimize` 与 `lsplant.cc`。
- [Vector](https://github.com/JingMatrix/Vector)：LSPosed 社区分支的 README 与支持范围。

**AOSP 与 Android 官方文档**

- [Android 官方：Zygote](https://source.android.com/docs/core/runtime/zygote)：应用进程从 Zygote fork 的机制。
- [Android 官方：Android Runtime (ART)](https://source.android.com/docs/core/runtime)：ART 的编译与执行模型。
- [Android 官方：Verified Boot](https://source.android.com/docs/security/features/verifiedboot)：启动镜像的完整性验证。
- [Android 官方：SELinux](https://source.android.com/docs/security/features/selinux)：Android 的强制访问控制模型。
