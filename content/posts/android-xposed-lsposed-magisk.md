---
title: Xposed、LSPosed 与 Magisk 的原理
dek: 启动镜像、Zygote 与 ART 方法替换
excerpt: Magisk 修改启动镜像并在系统启动早期运行守护进程；原版 Xposed 替换 Zygote 的启动程序与一部分 ART；LSPosed 靠 Zygisk 把兼容 Xposed API 的运行时和模块送进选中的应用进程。三者改动点不同，经常一起出现在 root 教程里，却很少被分开解释。
date: 2026-12-14
time: 23:54
minutes: 35
tag: Android
hot: true
note: 文中涉及的版本状态截至 2026 年 12 月；不同机型、ROM 与 ART 实现会改变具体行为。本文只讨论公开实现与原理，不提供安装步骤或绕过完整性检查的方法。
---
![封面：Xposed、LSPosed 与 Magisk 的原理](/images/android-xposed-lsposed-magisk/00-cover.webp)

Magisk、Xposed 与 LSPosed 经常一起出现在 root 教程中，改动的位置却不同。Magisk 修改启动镜像并在系统启动早期运行守护进程，提供 su、systemless 挂载与 Zygisk；原版 Xposed 替换 Zygote 的启动程序与一部分 ART，在 Zygote 中加载模块；LSPosed 通过 Zygisk 把兼容 Xposed API 的运行时和选中的模块加载到应用进程中。

下面按执行顺序说明：Magisk 如何进入启动流程，模块、挂载和 su 如何工作；原版 Xposed 如何启动、加载模块并修改 ArtMethod；Zygisk 如何向 Zygote 注入；LSPosed 如何加载框架和模块；LSPlant 如何在未修改的 ART 上完成方法替换；版本、权限和稳定性方面的限制放在第 8 节。

## 1. 组件、位置与职责

Magisk、Zygisk、原版 Xposed、LSPosed 与 Xposed 模块分别位于下列位置。

表：组件的位置、权限与职责

| 组件 | 位置 | 身份与职责 |
|---|---|---|
| Magisk | 启动镜像、init 阶段、`magiskd` | root。提供 su、模块与挂载、resetprop 和 Zygisk |
| Zygisk | Zygote 与 fork 后的子进程 | 原生模块接口。pre 阶段持有 Zygote 权限，post 阶段在应用沙箱中 |
| 原版 Xposed | `app_process`、`libart.so` 与各应用进程 | 由 root 安装；模块在目标进程运行；实现 Xposed API 82 |
| LSPosed | 原生模块在 Zygote，Java 层在目标进程 | 守护进程以 root 运行；模块以目标应用权限运行；实现 Xposed API 与作用域 |
| Xposed 模块 | 目标应用进程 | 使用目标应用权限，通过 Xposed API 注册方法回调 |

### 1.1 root、注入与 hook

root 指进程取得的 uid 0、capabilities、SELinux 域，以及可选的挂载命名空间。Android 中 uid 0 仍受 SELinux 与 capability 检查；MagiskSU 把 root shell 放进 `u:r:magisk:s0`，并按需切换挂载命名空间。

hook 指把一个方法调用转到自己的代码。对 Java 方法而言，需要修改 `ArtMethod` 的入口并保存原入口。注入指把代码或共享库加载到目标进程，可以通过替换启动文件、在 Zygote 中加载原生库，或者向已经创建的进程装入 DEX 完成。

这三者的权限含义不同。Magisk 模块中的脚本由 `magiskd` 以 root 执行。LSPosed 的模块代码在目标应用进程里运行，使用目标应用的 uid 和 SELinux 域；它要 root 时必须再发 `su` 请求。Magisk 拥有 root，不会使 LSPosed 模块自动获得 root。

### 1.2 Xposed API 与 Xposed 实现

模块编译时依赖的 Xposed，指 `de.robv.android.xposed` 这套 Java 接口：入口类、`XposedBridge`、`XC_MethodHook` 等。原版 Xposed 是 rovo89 的实现；EdXposed 和 LSPosed 实现了同一套接口。原版框架的官方支持停在 Android 8.1；后续实现兼容 API 82，并把它扩展到 93，LSPosed 还接入了独立的 libxposed API。

Zygisk 不实现 Xposed API。它的原生模块可以 hook JNI 方法表或动态库的 PLT；LSPosed 以 Zygisk 模块的形式运行，在目标进程里用 LSPlant 修改 Java 方法。LSPosed 对 `ArtMethod` 的修改发生在 Java 层，Zygisk 的原生 hook 发生在 JNI 和动态库层，两者可以同时存在。

![各组件在启动链中的位置](/images/android-xposed-lsposed-magisk/01-overview.webp)

图 1：各组件在启动链中的位置。Magisk 作用于启动镜像与 init，Zygisk 作用于 Zygote 的特化路径，Xposed 与 LSPosed 在应用进程内修改 Java 方法。

## 2. Magisk 的启动流程

Magisk 的修改从启动镜像开始。锁定的 Bootloader 会校验启动镜像，安装 Magisk 需要先解锁；部分设备还需要处理 `vbmeta`。解锁后刷入修补过的镜像，内核不变，ramdisk 中的 `/init` 替换为 `magiskinit`。

### 2.1 启动镜像与 magiskinit

启动镜像包含内核与 ramdisk。不同设备的启动镜像可能是 `boot`、`init_boot`、`vendor_boot` 或 `recovery`；安装流程会处理其中带 ramdisk 的那一个。`magiskboot` 解包镜像，把 `magiskinit` 和 Magisk 文件加入 ramdisk，再将入口改为 `magiskinit`，原来的 init 会保留。内核本身没有被替换。

内核启动后，`magiskinit` 作为 init 运行。此时 `/data` 尚未解密，SELinux 策略也还没有最终加载。它先挂载 `sysfs`、`procfs`、`devtmpfs` 等早期文件系统，然后完成以下工作：

- 在 2SI 设备上拦截第一阶段 init 的 `SwitchRoot`，让原生 init 先挂载动态分区，再把 `magiskinit` bind mount 到 `/system/bin/init`，取得第二阶段的控制权。
- 把 Magisk 的服务写入 init 的 rc 文件，并处理 `overlay.d`。
- 修改即将加载的 SELinux 策略。2SI 设备通过 `LD_PRELOAD` 的 `init-ld` hook `security_load_policy`；较早的 Treble 设备替换 `selinuxfs` 中的加载节点，并用 FIFO 暂停 init。
- 恢复并执行原始 init，之后 Android 继续启动。

模块的 `sepolicy.rule` 在 `/data` 可用之前就需要进入策略，Magisk 会先把它们存放在 pre-init 存储中，早期启动时读入。补丁后的策略建立 `magisk` 域和 `magisk_file` 类型，并允许 `zygote`、`shell`、`untrusted_app` 等客户端连接 Magisk 套接字；后面的 `su` 与 Zygisk 都依赖这些规则。

这些步骤都在用户态完成。`magiskinit` 能修改策略，是因为它在策略加载前取得了控制权；它的代码没有进入内核。

### 2.2 magiskd 与启动阶段

`/data` 解密并挂载后，init 触发 `post-fs-data`。Magisk 在这个阶段启动 `magiskd`，执行通用脚本与模块的 `post-fs-data.sh`，处理 `system.prop`，并构建模块挂载树。这个阶段会阻塞启动，脚本上限 35 秒，整个阶段约 40 秒。

之后 `late_start` 阶段执行 `service.sh`，不阻塞启动。`sys.boot_completed=1` 时，Magisk 重置失败启动计数，并最终确定 Zygisk 的状态。连续两次没有到达 boot-complete，Magisk 会进入安全模式，禁用所有模块与 Zygisk。这个机制按能否完成启动判断，不处理启动完成后才出现的应用崩溃。

Magisk 应用是管理器前端。`su`、模块挂载、Zygisk 开关与启动脚本由 `magiskd` 和启动服务负责；管理器不在时，root 环境仍然存在。

![Magisk 的启动流程](/images/android-xposed-lsposed-magisk/02-magisk-boot.webp)

图 2：Magisk 的启动流程。`magiskinit` 完成早期挂载与策略修改后交还原来的 init；`/data` 可用后，`magiskd` 启动并处理模块、脚本与挂载。

### 2.3 启动阶段获得的权限

Android 的用户态启动会把根文件系统、属性服务、SELinux 策略和 Zygote 配置完成。一个已经运行的应用即使后来取得 uid 0，仍处在自己的 SELinux 域中，未必能修改系统属性、挂载或重新加载策略。要修改这些内容，需要在策略加载前取得控制权，或者利用内核漏洞绕过当前策略。Magisk 选择前者。

Zygisk 的路径也依赖这一层的准备：`magiskd` 把 `libzygisk.so` 加入模块挂载树中的系统库目录，并在 `post-fs-data` 阶段写入 `ro.dalvik.vm.native.bridge` 属性；这些动作需要 root 与 SELinux 规则。Zygisk 不是单独安装的 root 方案。

## 3. Magisk 的模块、挂载与 root

Magisk 不改写 `/system` 分区块。模块保存在 `/data/adb/modules`，`magiskd` 在启动时构造挂载视图；root 权限由启动镜像、守护进程、SELinux 规则与 `magisk.db` 共同提供。

### 3.1 模块目录与脚本

一个已安装的模块是 `/data/adb/modules` 下的目录，不是常驻进程，也不是 APK 插件。它包含 `module.prop`、可选的 `system` 文件树、脚本、属性与策略文件。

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

这些脚本运行在 Magisk 自带的 BusyBox ash 中，`PATH` 也是 BusyBox 优先。模块安装阶段还会执行 `customize.sh`，由它决定如何解压、依据 ABI 与 API 级别选择文件，或者写入额外的脚本。安装成功、启动时脚本成功、运行中的应用行为正常，是三个不同的事件。

模块的权限来自 `magiskd` 的 root 身份，没有应用沙箱，也不受 Android 运行时权限约束。`/data/adb` 的 0700 权限挡住的是普通应用，不是已经获得 root 的模块。`disable` 与 `remove` 标记只影响后续的挂载和清理流程。

### 3.2 systemless 挂载

`post-fs-data` 阶段，`magiskd` 会读取所有启用模块的 `system`、`vendor`、`product`、`system_ext` 目录，在内存里构造一棵合并后的虚拟树。它把这棵树与设备上的真实目录逐项比较，再生成挂载操作。

普通文件用 bind mount 从模块目录挂到目标文件上，并重新挂载为只读。遇到目标不存在、目标是符号链接，或者模块要删除或替换一个节点时，直接 bind mount 不能解决，Magisk 会在 tmpfs 里重建父目录，把需要的文件逐个挂进去。`.replace` 会把整个目录换掉；字符设备 0:0 或空白文件节点会遮住原文件，达到删除效果。

整个过程没有写 `/system` 分区。dm-verity 校验的是块设备读出来的数据，而模块改变的是 VFS 层的挂载视图，块设备内容仍与 hash tree 对得上。挂载在 `post-fs-data` 完成，模块升级后要重启；OTA 之后启动镜像被更新，root 需要重新处理。

`magiskinit` 还支持启动镜像里的 `overlay.d`，它替换的是 rootdir 中的文件或追加 rc 脚本。这条路径不是 `/data/adb/modules` 的 systemless 机制。

![Magisk 模块的挂载关系](/images/android-xposed-lsposed-magisk/03-magisk-mounts.webp)

图 3：Magisk 模块的挂载关系。模块的 `system` 目录合并后，以只读 bind mount 出现在目标路径上；块设备与 dm-verity 的 hash tree 没有变化。

### 3.3 resetprop 与 DenyList

`resetprop` 读取并修改属性区域，绕过 Android 的属性服务；修改 `ro.*` 属性或使用 `-n` 时，`.rc` 里注册的 `on property:` 触发器和属性服务事件不会执行。模块的 `system.prop` 由它载入。

DenyList 只处理 Magisk 自己的挂载和 Zygisk 模块加载：在选中进程的挂载命名空间中卸载 Magisk 的 tmpfs 与模块挂载；处于强制状态时，Zygisk 会跳过这些进程中的模块。su 套接字、`magiskd`、属性值、Bootloader 状态和 SELinux 策略不在它的处理范围内。

MagiskHide 在 v24.0 被移除，替换为 DenyList；v31.1 又移除了应用重打包（stub）隐藏，Superuser 请求改为提前授权。到 2026 年 12 月，Magisk 不内置完整的隐藏方案，第三方模块可以另外实现。DenyList 不能让已经解锁、修改过启动镜像的设备变成原厂状态。

### 3.4 MagiskSU 与 su 流程

`su` 不是通过一个 setuid 的二进制提权的。客户端执行 Magisk 的 `su` applet，向 `magiskd` 的 UNIX 套接字发请求；`magiskd` 校验对端 uid 与可执行文件，查询 `magisk.db` 中的授权记录，然后 fork 出 root 子进程。子进程按请求切换 uid、gid、补充组、SELinux 上下文和挂载命名空间，设置 capability，并把 shell 的输入输出通过文件描述符接回客户端；需要 TTY 时分配 PTY。

root shell 的 SELinux 上下文是 `u:r:magisk:s0`，Magisk 的补丁策略把这个域设为 permissive；系统其他进程仍按原来的策略运行。root 身份并不关闭整个设备的 SELinux；它把当前进程放进一个权限更宽的域。

`su` 请求里有目标挂载命名空间。`-t <pid>` 选择该进程的命名空间，`-t 0`（旧的 `-M` 选项）选择 Magisk 的全局命名空间。同一个 root shell 中看到的模块文件会因进入的命名空间不同而不同；权限没有变化，挂载视图变了。

LSPosed 模块要访问 root 才能访问的资源，同样走这条路径：模块以目标应用的 uid 发起 `su`，由 Magisk 的授权规则决定是否允许。框架把模块送进进程，不改变进程的 uid。

![su 请求由客户端发起，身份切换发生在 magiskd 的子进程](/images/android-xposed-lsposed-magisk/04-magisk-su.webp)

图 4：MagiskSU 的 su 请求流程。客户端只发送请求与转接文件描述符，授权、fork 与身份切换由 `magiskd` 完成。

## 4. 原版 Xposed 的启动、模块加载与方法修改

原版 Xposed 不使用 Zygisk 或 Riru。它直接替换 Zygote 的启动程序并修改 ART。它的官方支持停在 Android 8.1；Android 9 之后的 Xposed API 由后续实现提供。

### 4.1 替换的文件与启动路径

Android 5.0 之后，Xposed 的安装包会把以下对象放进系统：

- `app_process32`、`app_process64` 的 Xposed 版本，以及指向它们的符号链接；
- `/system/framework/XposedBridge.jar`；
- `/system/lib(64)/libxposed_art.so`；
- 修改过的 `libart.so` 及相关库。

`app_process` 是 Zygote 服务的可执行程序。AOSP 的 `app_main.cpp` 解析 `--zygote`，启动 AndroidRuntime，再进入 `ZygoteInit.main`。Xposed 修改后的 `app_process` 会读取 `/system/framework/XposedBridge.jar`，把它加入 `CLASSPATH`，并把启动类从 `ZygoteInit` 换成 `de.robv.android.xposed.XposedBridge`。非 Zygote 的工具进程使用 Xposed 的另一个入口。

`XposedBridge.main` 先初始化资源 hook 与本地库，调用 `XposedInit.loadModules()`，然后进入原始的 `ZygoteInit.main`。普通应用进程不从 `app_process` 重新开始；它们由常驻的 Zygote fork 出来，继承 Zygote 已经加载的模块类和回调。`libart.so` 也被替换，Xposed 在 ART 内部增加的 hook 标志与分发逻辑来自这部分修改；方法修改的机制在 4.3 节说明。

安装需要写系统分区，通常以解锁 Bootloader 和 root 为前提。Magisk 后来提供了 systemless Xposed，在启动时挂载同样的文件；它改变安装方式，没有改变 Xposed 对 `libart.so` 的依赖。

![原版 Xposed 的启动流程](/images/android-xposed-lsposed-magisk/05-xposed-boot.webp)

图 5：原版 Xposed 的启动流程。替换后的 `app_process` 用 XposedBridge 代替 `ZygoteInit` 作为启动类，加载模块后再进入原始启动流程。

### 4.2 模块加载

模块来自 `/data/data/de.robv.android.xposed.installer/conf/modules.list` 之类的文本列表，每个条目是一个 APK 路径。XposedBridge 为每个 APK 建立父加载器为 boot classpath 的 `PathClassLoader`，读取 `assets/xposed_init` 中的入口类，实例化实现了 `IXposedMod` 的类。Zygote 启动时，实现 `IXposedHookZygoteInit` 的模块收到 `initZygote`；实现 `IXposedHookLoadPackage` 的模块把回调加入全局集合。

模块 APK 的入口信息分布在两个位置：`AndroidManifest.xml` 里的 `xposedminversion` 供安装器判断 API 兼容性，`assets/xposed_init` 里的类名告诉框架先加载哪个类。APK 安装好后不会自动执行，只有它被加载到某个进程、框架触发回调时，代码才有机会运行。

应用的 `handleLoadPackage` 由 Xposed 在 `ActivityThread.handleBindApplication`（或 `system_server` 的启动方法）上的 hook 触发，调用发生在 `Application.onCreate()` 之前。原版 Xposed 没有按应用勾选的作用域；启用列表中的每个模块都会进入每个进程，由模块自己检查 `lpparam.packageName`。启用或禁用一个模块要重启，因为模块列表在 Zygote 启动时已经读完。

模块代码和 API 类在 boot class loader 可见的空间里，目标应用的类要通过 `lpparam.classLoader` 访问。模块的静态字段在 Zygote 中初始化，fork 后各进程拿到写时复制的副本；一个应用进程对静态变量的修改不会传播到其他应用。

Xposed 也支持资源 hook。它替换 `ResourcesManager` 创建的对象，用 `XResources` 子类承载替换；这同样依赖 framework 内部结构。

### 4.3 ArtMethod 与原版 Xposed 的方法修改

在 ART 里，一个 Java 方法对应一个 `ArtMethod`。对象里有声明类、访问标志、Dex 方法索引，以及若干指针：Dex 缓存、JNI 数据、快速编译代码入口、解释器入口。不同 Android 版本的字段布局会变，调用语义保持稳定：调用者通过 ArtMethod 找到当前有效的入口，再跳过去执行。

入口可能指向 AOT 编译好的机器码，也可能指向解释器桥或通用 JNI 跳板。JIT 编译、AOT 内联、去优化都可能改变实际执行的路径。任何 Java hook 方案都要先保存原方法的状态，再让新调用落到自己的代码上，并且能在回调要求时执行原方法，因此通常都会保留一个备份方法。

原版 Xposed 把 hook 能力编进了 `libart.so`。`EnableXposedHook` 在类加载器的分配区里复制一份 ArtMethod 作为备份，创建 `XposedHookInfo` 保存备份方法、反射对象与模块附加信息；随后把目标的 JNI 入口指向这份信息，把 quick 入口指向代理调用处理器，清除 code item，调整访问标志。调用者缓存与已编译代码被置为失效，正在执行的栈帧被替换成备份方法。

调用目标方法时，ART 进入代理入口，由 `entrypoint_utils` 调到 `XposedBridge.handleHookedMethod`。它按顺序执行模块回调，在需要时通过备份方法调用原实现。同一方法的多个 Xposed API 回调共用同一个回调集合，按优先级排序。

### 4.4 API 版本与支持边界

原版 Xposed 的 API 级别是 82。EdXposed 与 LSPosed 在兼容 82 的同时，把旧版 Xposed API 扩展到 93；再往后，LSPosed 接入了独立的 libxposed API。模块的 `AndroidManifest.xml` 里，`xposedminversion=82` 或 `93` 指的是模块 API 的级别，不是 Android 版本，也不是 LSPosed 的版本号。要求 82 的模块可以在原版 Xposed 与后续实现上加载；要求 93 的模块依赖 EdXposed 或 LSPosed 的扩展。

原版 Xposed 的框架构建必须与 Android SDK 和架构匹配。它替换 `libart.so`，而 ART 的类布局、JIT、去优化和编译器行为在每个 Android 大版本上都可能变化，所以安装包只能按 SDK 提供不同的库。Android 9 之后，官方没有继续维护这条移植链路。API 82 的模块生态由 EdXposed 与 LSPosed 接续；模块保留旧的类名与回调，新的实现负责 ART 适配。

## 5. Zygisk 与 Zygote 注入

Zygote 注入把加载器放进 Zygote 进程，而不是替换系统分区里的 `app_process` 与 `libart.so`。应用进程都从 Zygote fork，因而会继承已经加载的加载器。Riru 与 Zygisk 都使用这个入口。

### 5.1 Riru 与 EdXposed

Riru 只负责注入。早期版本替换 Zygote 会加载的 `libmemtrack`；从 v22.0 起改用 `ro.dalvik.vm.native.bridge`。AndroidRuntime 会把这个属性指向的共享库当作 native bridge 加载；Riru 借这个加载点进入 Zygote，然后 hook `jniRegisterNativeMethods`，替换 `Zygote.nativeForkAndSpecialize` 与 `nativeForkSystemServer`，在每次 fork 时调用模块的 pre/post 回调。

`libmemtrack` 原本由系统其他组件使用，替换容易引入兼容问题；native bridge 只依赖运行时启动时的一次库加载。`ro.dalvik.vm.native.bridge` 原本用于 ABI 转译等场景，它的价值在于系统会自动加载和卸载属性指定的库，不需要修改 `app_process` 或 `libart.so`。

EdXposed 在 Riru 上实现原版 Xposed 的 API，API 级别为 93，兼容 82 的模块。它支持 Android 8.0 到 11，hook 引擎使用 YAHFA 或 SandHook。Riru 把加载器送进 Zygote，EdXposed 再处理 Java 方法的 hook。该项目最后提交在 2021 年 3 月，Riru 已标注弃用；LSPosed 的 README 把 EdXposed 列为 fork 来源。

### 5.2 Zygisk 的加载与回调

Zygisk 在 Magisk v24.0 引入，是 Magisk 自己的原生注入 API。它和 Riru 都从 Zygote 进入，区别在于 Zygisk 定义了模块生命周期、ABI 适配的 companion、JNI 与 PLT hook 接口，并纳入 Magisk 的模块体系。

以 Magisk 31.1 的代码为准，Zygisk 的路径如下：

1. `magiskd` 把 `libzygisk.so` 放进模块挂载树中的系统库目录，并把 `ro.dalvik.vm.native.bridge` 设为 `libzygisk.so`；原来的值非空时接在后面。
2. Zygote 启动时，AndroidRuntime 按该属性加载 native bridge，进入 `libzygisk.so` 的 `NativeBridgeItf`。Zygisk 借机 hook `dlclose`、`strdup` 等 PLT 函数，并替换 Zygote 的 JNI 方法。
3. `nativeForkAndSpecialize`、`nativeForkSystemServer` 等入口被换成 Zygisk 的包装。包装函数先自己 fork，子进程中才加载模块库，调用 `onLoad` 与 `pre*Specialize`；随后执行原来的特化流程，再调用 `post*Specialize`。
4. 模块需要 root 时，通过 `connectCompanion()` 连接每个 ABI 对应的 `zygiskd`；后者由 `magiskd` 以 root 身份启动。
5. 模块可以替换 JNI 原生方法表、注册 PLT hook，也可以在 `post*Specialize` 时请求 dlclose 自己。Zygisk 不提供 Java 方法的 before/after 回调。

第 3 步决定了模块代码运行在哪个进程、哪个权限阶段。模块库在子进程里加载；pre 回调先于沙箱执行，持有 Zygote 的权限，`AppSpecializeArgs` 中的 uid、gid、gids、nice_name 等字段是引用，可以读取和覆盖；post 回调在沙箱内执行，拿到的是只读参数。Zygote 主循环和尚未 fork 的父进程不执行这些代码。

需要 root 的模块要在 pre 阶段建立 companion 连接并保留文件描述符，或让 companion 完成工作；`setOption(FORCE_DENYLIST_UNMOUNT)` 只在 pre 阶段有意义。这些限制来自 pre 与 post 所处的 SELinux 域和进程权限。

### 5.3 Zygisk 模块 API 的边界

`hookJniNativeMethods` 接收 `JNINativeMethod` 数组，替换 JNI 方法表中的函数指针，并返回旧指针；`pltHookRegister` 与 `pltHookCommit` 替换动态库的 PLT 解析结果。两者都要求模块知道目标类或 ELF 中的符号。按类名、方法名与参数类型查找并 hook Java 方法，是 Xposed API 与 LSPosed 提供的接口，不来自 Zygisk。

Zygisk 模块是带 `zygisk/<abi>.so` 的 Magisk 模块。API v5 要求 Magisk 27.0 以上；Zygisk 的注入实现本身在版本间改过多次，更新日志里出现了 v26 的 loader 库方案与 v27 的新代码注入机制，模块依赖的是回调接口。

Zygisk 也可以不用 Magisk 内置实现。Zygisk Next 为 KernelSU 等管理器提供独立的 Zygisk 层，NeoZygisk 用 ptrace 实现同一套 API。两者的注入细节不同，模块看到的 API 相同。

## 6. LSPosed 的进程注入与模块加载

LSPosed 通过 Zygisk 或 Riru 的注入能力把 Java 层送进目标进程，同时保留 Xposed API。它由 root 身份的守护进程、原生加载器、目标进程中的 Java 框架和管理器组成。

### 6.1 守护进程、管理器与作用域

`lspd` 守护进程由 Magisk 模块的启动脚本以 root 身份运行，通过 `app_process` 启动独立的 Java 程序。它保存配置数据库、模块 APK 列表与作用域表，并对外提供 Binder 服务。管理器 App 只负责通过 Binder 修改配置；它不需要随每次 fork 启动。

每次应用进程从 Zygote fork 出来，LSPosed 的原生加载器会询问守护进程这个进程是否在作用域里、应该加载哪些模块。结果为空，就不往这个进程里送 Java 框架和模块。守护进程按进程名、uid 等信息查询缓存的作用域表，1.9.x 的 `ConfigManager.shouldSkipProcess` 在没有缓存条目时直接跳过该进程。

作用域记录模块要进入哪个应用包的哪个用户。它不是权限沙箱：被勾选的应用中，模块使用该应用的 uid 与 SELinux 域，能访问该应用能访问的数据。把模块勾进“系统”则会进入 `system_server`，影响范围是整个系统服务。

作用域改变后，目标应用需要重新启动进程才生效，LSPosed 一般要求强制停止应用；涉及系统作用域或框架自身更新时要重启。原版 Xposed 连启用单个模块都要重启 Zygote，因为模块集合在启动时已经固定。

LSPosed 1.9.x 仍提供 Riru 版本，后续分支主要使用 Zygisk。它的原生加载器还需要处理隔离进程、child zygote 等特殊情况，这些进程不会进入普通应用的作用域路径。

### 6.2 应用进程的启动流程

LSPosed 的原生部分在 Zygote 中注册 Zygisk 回调，Java 部分在目标进程里加载。两者的关系如图 6。

![LSPosed 的组件与进程结构](/images/android-xposed-lsposed-magisk/06-lsposed.webp)

图 6：LSPosed 的组件与进程结构。`lspd` 负责配置和模块列表，原生加载器把 LSPDex、LSPlant 与作用域内的模块送进目标进程。

一次普通应用的启动过程如下：

1. Zygote fork 出子进程；LSPosed 的 Zygisk 模块在 `preAppSpecialize` 判断是否跳过。隔离进程、child zygote 等会被跳过。
2. 特化完成后的 `postAppSpecialize` 中，原生加载器请求守护进程的 Binder 服务，取回 LSPDex、混淆映射与模块信息；不在作用域里的进程到此结束。
3. 原生加载器在进程内初始化 LSPlant，并安装启动 hook：`DexFile` 的 open 方法、`LoadedApk` 的构造与 `createOrUpdateClassLoaderLocked`、`ActivityThread.attach` 等。
4. `LoadedApk` 与类加载器准备好后，LSPosed 为作用域内的模块加载 DEX、建立类加载器，把 `handleLoadPackage` 派发给模块。这一步发生在 `Application.onCreate()` 之前。

这些代码都在内存里。目标应用的 APK 没有被改写，系统的 `app_process` 与 `libart.so` 也没有被替换；LSPosed 自己作为 Magisk 模块安装。LSPosed 加载模块 DEX 与执行模块回调的时机如图 7。

![应用进程的启动阶段与模块回调时机](/images/android-xposed-lsposed-magisk/07-process-timeline.webp)

图 7：应用进程的启动阶段与模块回调时机。Zygisk 的 pre 回调在沙箱之前执行，post 回调在沙箱中执行；LSPosed 的 Java 框架在 post 阶段进入，模块回调等到 `LoadedApk` 与类加载器就绪之后。

### 6.3 模块入口与类加载器

LSPosed 认两种模块入口。旧格式是 `assets/xposed_init`，类实现 `IXposedHookLoadPackage`；新格式是 `META-INF/xposed/java_init.list`，类继承 `io.github.libxposed.api.XposedModule`。公开的 2024 年初源码同时保留两条路径，旧模块不需要修改就能加载。

新接口里，hooker 类用 `@XposedHooker` 标记，before 与 after 分别用 `@BeforeInvocation` 和 `@AfterInvocation` 标注，模块通过构造器拿到 `XposedInterface`；旧接口的 `XC_MethodHook` 回调由 `LSPosedBridge` 兼容。两条路径最终进入同一个 `HookBridge` 与 LSPlant。

API 93 的一个代表是新版 XSharedPreferences。模块把 `xposedminversion` 设为 93 以上并声明 `xposedsharedprefs` 后，LSPosed 会重定向它的首选项目录，避免直接读取其他应用的私有文件。API 82 的模块沿用旧路径；两套偏好设置机制由模块 `AndroidManifest.xml` 里的版本号与 meta-data 决定。

类加载器是模块失败的高发处。LSPosed 为模块建立独立的 `LspModuleClassLoader`，并检查模块加载到的 API 类是否与框架加载的是同一个类。如果模块把 `de.robv.android.xposed.*` 一并打包，会出现两份 `XposedBridge`，框架会拒绝加载并写日志。这个问题在 LSPosed、EdXposed 与原版 Xposed 上都会出现，因为 API 类必须由框架提供。

模块拿到的是自己的类加载器，目标应用的类通过 `lpparam.classLoader` 访问。`handleLoadPackage` 触发得早，目标应用里要 hook 的类往往还没加载；模块需要在类加载器上预置 hook，或等到更晚的生命周期再安装。

`LoadPackageParam` 提供 packageName、processName、classLoader、appInfo 与 `isFirstApplication` 等字段。一个应用可以有多个进程，每个进程单独 fork、单独加载模块 DEX；同一模块在各进程里各有类加载器和静态字段，静态变量不会跨进程共享。

资源 hook 也保留了下来。LSPosed hook `ResourcesManager` 的资源创建方法，在 `Resources` 创建后把它替换为 `XResources` 子类，再触发 `IXposedHookInitPackageResources`。`handleLoadPackage` 之前，模块代码已经通过 LSPosed 的类加载器进入进程；此后的 before/after 回调都在目标应用的线程上执行。

### 6.4 system_server

`system_server` 的路径与普通应用不同。LSPosed 在 `postServerSpecialize` 后加载 LSPDex 与 LSPlant，hook `ZygoteInit.handleSystemServerProcess`，接管 system_server 的 Java 启动；随后在 `SystemServer.startBootstrapServices` 之前派发作用域为“系统”的模块。

系统作用域的模块能 hook 包管理器、权限检查、活动管理等 framework 服务，运行在 `system_server` 的权限上下文中。它比一个普通应用作用域的模块影响范围大得多。

## 7. LSPlant 的 ART 方法 hook

原版 Xposed 通过修改 `libart.so` 完成方法替换；LSPosed 使用 LSPlant，在未修改的 `libart` 上完成同类操作。两者的差别主要在如何找到 ART 内部函数、如何替换入口，以及如何维护 JIT 与类链接器的状态。ArtMethod 的结构与方法入口在 4.3 节已经说明。

### 7.1 LSPlant 的运行时修改

LSPlant 启动时在进程内解析 `libart` 的符号，取得 ART 内部函数的地址，再安装自己的 inline hook；LSPosed 传入的底层 inline hooker 是 Dobby。它要处理 JIT、类链接器、instrumentation、内部 JNI id 管理和去优化路径；只改入口点不够，还要让这些子系统在方法被替换之后继续工作。

这些内部 hook 服务于 LSPlant 自身，模块开发者不会直接调用它们。方法入口被替换之后，类链接器缓存、JIT code cache 的代码移动、调试与去优化回调都可能继续引用旧地址；LSPlant 要在这些路径上更新或失效旧入口。原版 Xposed 把同类逻辑直接写进 `libart`，LSPlant 把它们放在运行时 hook 里。

`Hook()` 为目标方法生成一个运行时的 DEX 类，里面有一个同签名的 hook 方法、一个备份方法，以及一个存放 hooker 对象的静态字段。`DoHook` 暂停所有线程，把目标 ArtMethod 复制到备份，生成可执行的 trampoline，让目标入口跳到 hook 方法；目标被标记为不可再编译，hook 关系记录在 LSPlant 的表里。hook 方法最终进入 `LSPosedBridge`，由它合并新旧 API 的回调、调用备份方法并处理返回值与异常。

![原版 Xposed 与 LSPlant 的 ArtMethod hook](/images/android-xposed-lsposed-magisk/08-art-hook.webp)

图 8：原版 Xposed 与 LSPlant 对 ArtMethod 入口的处理。两者都保留备份方法，原版 Xposed 依靠修改过的 libart 与代理调用处理器，LSPlant 依靠运行时生成 trampoline。

### 7.2 内联与 hook 时机

源码里写着 hook、日志里没有回调，常见原因有下面几类。

- 方法已被内联。AOT 或 JIT 把短方法编进调用者，改被调方法的入口不会影响已经生成的机器码。
- 类加载顺序。`findAndHookMethod` 需要类与类加载器；目标类还没出现时会抛 `ClassNotFoundError`，或者 hook 到了另一个类加载器里的同名类。
- 方法签名不匹配、R8 改名、接口或抽象方法。Xposed API 不能直接 hook 抽象方法或接口方法；签名必须与运行时一致。
- 模块类加载器冲突。模块自带 Xposed API 类会导致两份类。
- 资源 ID 或厂商定制造成的差异。

LSPlant 提供 `Deoptimize`，LSPosed 还内置了一份预计算的调用者列表（`InlinedMethodCallers`），在启动阶段对已知的 boot image 方法做去优化。它们覆盖的是常见 framework 路径，不解决任意应用代码的内联。对于应用侧，最可靠的做法仍是尽早 hook，把 hook 放在方法第一次执行之前。

### 7.3 回调、并发与多个模块

`beforeHookedMethod` 可以设置返回值并跳过原方法；跳过后，该回调之后的 before 与对应 after 不再执行。`afterHookedMethod` 逆序执行，能观察结果或替换它。模块回调抛出的异常会被框架记录，并恢复调用前的状态；这不是 Java 的 try/catch 语义，模块不能依赖异常传播来改变被 hook 方法的行为。

多个模块 hook 同一方法时，LSPlant/LSPosed 只有一份底层 hook，回调在 Java 层排队；原版 Xposed 也一样。新加的模块不会覆盖前一个模块，除非模块使用 `XC_MethodReplacement` 提前返回，从而跳过后续回调。

安装 hook 时暂停所有线程，解决的是修改入口瞬间的可见性。进入回调之后，多个线程仍可能并发执行同一个被 hook 方法，回调和原方法都在调用线程上。模块里的锁、缓存、`ThreadLocal` 与懒初始化要按多线程处理。把高频方法 hook 成一个全局锁，会把原本很短的调用变成锁竞争点。

对 native 方法，处理路径不同。有的调用通过 JNI 注册，有的由 native 代码直接跳转，修改 Java 方法入口未必能截住。Zygisk 的 `hookJniNativeMethods` 改的是 JNI 方法表，PLT hook 改的是动态库的函数绑定，两者与 LSPlant 的 Java 方法 hook 不在同一层。

## 8. 版本、权限与稳定性

这些实现都依赖 Android 内部接口。不同版本的 ART、SELinux 与 Zygote 行为会改变兼容范围；root 与 hook 还会带来权限、检测和稳定性成本。

### 8.1 版本与兼容性

截至 2026 年 12 月，各组件公开的支持范围如下。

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

这些范围要按组件分别看。Zygisk 在 Magisk 31.0 支持 Android 17，LSPosed 1.9.2 的 README 仍是 Android 8.1 到 14，只有后续社区分支提供更新的支持。Xposed API 兼容与 Android 版本兼容也是两件事：前者由 `de.robv.android.xposed` 的类签名与扩展 API 定义，后者由注入层与 LSPlant 对 ART 的适配决定。一个模块声明支持 API 82，并不意味着它在 Android 16 上能加载；一个框架支持 Android 16，也不意味着每个老模块都能工作。

SELinux 策略格式、Zygisk 的加载条件与 ART 内部布局都会随系统更新变化。Magisk 30.7 为 Android 16 QPR2 做过适配，31.0 补上 Android 17。使用 16 KB 页的设备要求原生模块按 16 KB 对齐；Magisk v28 支持 16 KB 页，如果第三方 Zygisk 模块仍按 4 KB 页假设构建，加载或分配可执行内存时可能失败。Zygisk API v5 向后兼容指的是模块二进制能被新 Magisk 加载，并不意味着被 hook 的 framework 方法或 ART 内部结构不变。

### 8.2 权限与信任边界

Magisk 把 root 模块视为可信代码。模块可以在 `post-fs-data` 修改文件、属性与开机脚本，可以在任何进程发 `su` 请求。挂载可逆不限制这些行为造成的后果，因为脚本可能已经把结果写入 `/data` 的其他位置。

Zygisk 默认把模块代码放进每个匹配进程。`pre*Specialize` 还没有被应用沙箱约束，`post*Specialize` 已经在应用里；需要 root 时，它还有 companion 通道。Zygisk 的 pre 回调可以修改 `AppSpecializeArgs`，能在目标应用降权前改变 uid、gid 或补充组，这比只 hook 一个 Java 方法的权限更大。

LSPosed 的作用域减少了进入的应用数量，但被勾中的应用里，模块拥有该应用的权限；系统作用域的模块拥有 `system_server` 的权限。作用域决定模块进入哪些进程，不限制模块在进程内使用该进程的权限。模块仓库、APK 签名与社区声誉可以减少风险，但它们不是沙箱；Xposed API 没有类似 Android 运行时权限的机制。

### 8.3 检测

Magisk 的痕迹分布在启动镜像、Bootloader 状态、SELinux 策略、挂载、su 套接字、属性与模块包名。DenyList 只处理其中一部分，应用还能从系统 API 与内核接口看到其他部分。MagiskHide 已经被移除，31.1 又移除了应用重打包，Magisk 不再自带完整的隐藏方案。

Xposed/LSPosed 的方法改动在内存里，重启就消失，但并非不可观察。被 hook 的 ArtMethod 入口与调用行为、栈帧、类加载器、内存映射中的框架库、模块包名与管理器通道都可能留下差异。模块是否能隐藏自身，和它是否只修改了 Java 方法入口，是两个问题。

应用进程内的检查也有局限。应用读到的类、方法、栈帧与资源都在同一套运行时里，可能正被同一个 hook 改写；风控如果只依赖进程内自检，就很难对抗一个愿意修改这些自检结果的模块。完整性判断因此还会结合设备启动状态、安装来源与硬件支持的密钥认证。Play Integrity、银行与支付应用的完整性检查会验证启动状态、设备是否解锁、应用签名与系统属性；本文不讨论规避这些检查的方法。

### 8.4 性能与恢复

每次进入被 hook 的方法都会多经过一层 trampoline、回调和返回值处理；Xposed API 还把参数放在 `Object[]` 中传给回调，基本类型需要装箱。hook 的方法越多、调用越频繁，开销越明显。去优化会把已编译方法退回解释执行，可能拖慢应用启动与热点路径。作用域能把模块限制在少数进程，减少需要加载的模块数量，但不能消除被 hook 方法自身的开销。

稳定性问题通常出现在 Zygote 与 `system_server`。Zygote 里的原生加载器或 PLT hook 失败会让所有 fork 失败；`system_server` 的 hook 崩溃会拖垮整个系统。模块的 Java 异常会被框架捕获，但 native 层崩溃和框架调用的副作用不会被 try/catch 兜住。

Magisk 的安全模式处理开机循环，不处理某个应用启动后崩溃。LSPosed 修改模块后强制停止目标应用，是为了让新进程按新作用域重新加载；已经运行的进程仍保留旧模块。原版 Xposed 的方法改动与 LSPosed 的注入都在内存里，重启后消失；Magisk 的挂载与启动镜像修改则要禁用模块、重刷启动镜像或恢复原厂镜像才会消失。

模块不生效时，可以按模块是否被识别、作用域是否命中、目标进程是否重启、入口类是否加载、hook 是否注册、目标方法是否被调用的顺序检查。这条顺序与第 6、7 节描述的加载路径相对应。

## 参考资料

**Xposed 与 EdXposed**

- [rovo89/Xposed：原生部分](https://github.com/rovo89/Xposed)：`app_main.cpp`、`xposed.cpp`、`libxposed_art.cpp`。
- [rovo89/XposedBridge](https://github.com/rovo89/XposedBridge)：`XposedBridge.java`、`XposedInit.java` 与模块入口约定。
- [rovo89/android_art](https://github.com/rovo89/android_art)：`runtime/art_method.cc`、`runtime/entrypoints/entrypoint_utils.cc` 里的 `EnableXposedHook` 与回调分发。
- [Xposed Framework API](https://api.xposed.info/)：`IXposedHookLoadPackage`、`XposedBridge` 等模块入口方法及其 API level 标注。
- [XDA：Xposed Framework for Android Lollipop is Here!](https://www.xda-developers.com/xposed-framework-for-android-lollipop-is-here/)：Android 5.0 安装包包含 `app_process`、`libxposed_art.so`、修改过的 `libart.so` 与 `XposedBridge.jar`。
- [ElderDrivers/EdXposed](https://github.com/ElderDrivers/EdXposed)：支持范围、Riru 依赖、API 93 与 YAHFA/SandHook。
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
- [LSPosed v1.9.2](https://github.com/LSPosed/LSPosed/releases/tag/v1.9.2)：GitHub 上的最后一个公开 release。
- [LSPosed 公开仓库的最后一个提交](https://github.com/LSPosed/LSPosed/commit/df74d83eb03a44cc6ad268841ac2ada28d077c77)：2024-01-07。
- [LSPlant](https://github.com/LSPosed/LSPlant)：支持范围、`Hook` / `UnHook` / `Deoptimize` 与 `lsplant.cc`。
- [Vector](https://github.com/JingMatrix/Vector)：LSPosed 社区分支的 README 与支持范围。

**AOSP 与 Android 官方文档**

- [Android 官方：Zygote](https://source.android.com/docs/core/runtime/zygote)：应用进程从 Zygote fork 的机制。
- [Android 官方：Android Runtime (ART)](https://source.android.com/docs/core/runtime)：ART 的编译与执行模型。
- [Android 官方：Verified Boot](https://source.android.com/docs/security/features/verifiedboot)：启动镜像的完整性验证。
- [Android 官方：SELinux](https://source.android.com/docs/security/features/selinux)：Android 的强制访问控制模型。
