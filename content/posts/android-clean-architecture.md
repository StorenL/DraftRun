---
title: 从圆圈到分层：Android 官方仓库里的 Clean Architecture
dek: 官方文档、示例仓库与那场争论
excerpt: 2024 年 nowinandroid 的讨论区为一个依赖方向争了十几轮，官方最后把立场压成两句话：domain 层是可选的，而且它依赖 data 层。文中对着官方文档、示例仓库和模块图，把这件事从头理一遍。
date: 2026-11-29
time: 13:51
minutes: 40
tag: Android
hot: true
note: 版本口径以官方文档 2026-11 快照、nowinandroid 与 architecture-samples 主干为准。
---
![封面：四个圆圈与三层架构](/images/android-clean-architecture/00-cover.webp)

2024 年 2 月下旬，`android/nowinandroid` 的讨论区出现一个帖子，标题是 `[Bug]: Breaking SOLID principles and Clean Architecture.`。发帖人贴了模块依赖图，指出 `:core:domain` 依赖 `:core:data`：在 Clean Architecture 里，这条边方向反了。他又补了一句，repository 接口放在 data 模块，用例层没有把契约握在手里，等于把最重要的一层做成了门面。

帖子下面争了十几轮。3 月 11 日，项目的技术负责人 dturner 回了一段，把官方立场压成两句话：

> In the official guidance: the domain layer is optional. The domain layer depends on the data layer, not the other way round.

这段话不带辩论技巧，但它解释了为什么两拨人读同一份代码会得出相反的结论。官方文档里 domain 可选，箭头从 domain 指向 data；Clean Architecture 里 domain 必需，接口在 domain，data 实现它。两套东西都叫 domain layer，指的却不是同一件事。

这篇博客只做一件事：把这些差异落到文件、Gradle 行、测试和日期上，再给出可执行的取舍。材料全部来自公开渠道：四页架构文档、三个官方仓库、Clean Architecture 原文，以及上面那个讨论。路径都可以点开核对；星标与提交数是 2026 年 11 月 29 日抓的，会变，但不影响结论。

## 1. 把 Clean Architecture 还原成三条约束

Clean Architecture 通常以一张图流传：四个同心圆，从里到外是 Entities、Use Cases、Interface Adapters、Frameworks & Drivers。图很好记，但它不是规则。2012 年 8 月 13 日那篇文章里，规则只有一条：

> The overriding rule that makes this architecture work is The Dependency Rule. This rule says that source code dependencies can only point inwards. Nothing in an inner circle can know anything at all about something in an outer circle.

文章开头还列了五个同族架构：Alistair Cockburn 的六边形架构、Jeffrey Palermo 的洋葱架构、Martin 自己的 Screaming Architecture、DCI、Ivar Jacobson 的 BCE。它们的形状不同，目标一致：分离关注点，把业务规则和外部细节隔开。Clean Architecture 是这组想法的合并版，所以它天然带着「圆圈数量可调」的基因。原文自己就写了：

> No, the circles are schematic. You may find that you need more than just these four. There's no rule that says you must always have just these four. However, The Dependency Rule always applies.

把这篇原文压干，剩下三条可以执行的东西。

**依赖单选向。** 编译期的 import 只能从外圈指向内圈。`UseCase` 可以 import `Entity`，反过来不行。

**内圈无知。** 内圈代码里不能出现外圈的名字：`Retrofit`、`Room`、`Context`、JSON DTO 都不行。原文的说法更严格：「the name of something declared in an outer circle must not be mentioned by the code in an inner circle」。

**跨边界换数据形状。** 原文专门提醒过：「data formats used in an outer circle should not be used by an inner circle」，跨边界传的应当是内圈用着最方便的结构，而不是把 Entity 或数据库行直接递过去。

三条约束里没有一条提到「要建几个目录」。四个圈只是示意，这一点原文写得相当明确。所以「Clean Architecture 等于 `presentation/domain/data` 三件套」这个等式，从一开始就不是原文的意思。

### 三件套是怎么长出来的

2014 年 8 月 19 日，Fernando Cejas 建了 `android10/Android-CleanArchitecture`。仓库描述写得很直白：用 Uncle Bob 的 clean architecture 方法架构 Android 应用的系列文章配套示例。抓取时有 15,526 个星标，模板结构仍然是很多人心里的标准答案：

```text
Android-CleanArchitecture/
├─ domain/         User.java
│                  interactor/{UseCase, GetUserList, GetUserDetails}.java
│                  repository/UserRepository.java
├─ data/           UserDataRepository implements UserRepository
│                  entity/{UserEntity, UserEntityDataMapper}.java
│                  net/、cache/
└─ presentation/   MVP：Activity + Presenter + UserModelDataMapper
```

这个仓库把三条约束做成了看得见的形状：接口在 domain，实现在 data，依赖从 data 指向 domain。它也顺手定义了一代 Android 工程师对 Clean Architecture 的第一印象：`UseCase` 基类、`Repository` 接口、三个模块、`presentation` 里放 MVP。

形状里有几个决定其实是可选的：domain 要不要单独成模块、接口放哪、UI 能不能碰 data。社区把整套形状当成必选项，问题就出在这里。十年后，官方仓库里的排法在这三处全都做了不同选择。

![从 2012 年的文章到 2024 年的仓库讨论](/images/android-clean-architecture/01-history.webp)

> 图里四个节点：2012 原文、2014 模板仓库、2017 前后的 Architecture Components、2024 年的讨论与补丁。2017 那个只作背景，不标具体月份。

## 2. 官方文档的版本：三层、可选 domain、箭头同向

官方架构指南的开头给出的最小结构是两层：

> Design every app with at least two layers:
> - The UI layer that displays app data on the screen.
> - The data layer that contains the business logic of your app and exposes app data.
>
> You can add an additional architectural layer called the domain layer to simplify and reuse the interactions between the UI and data layers.

三层图里有一句图注，很容易被跳过：

> Note: The arrows in the diagrams in this guide represent dependencies between classes. For example, the domain layer depends on data layer classes.

这句话是整个官方架构的坐标系。图里的箭头不是数据流，是编译期依赖。把箭头读成数据流，会得到完全相反的结论；把箭头读对，才会注意到 `domain → data` 这个方向和社区模板是相反的。

### domain 是可选的，而且官方专门提醒别混

domain 层页面的第一段就在说可选，第二段给了那句几乎是为这篇博客准备的注释：

> Note: The term "domain layer" is used in other software architectures, such as "clean" architecture, and has a different meaning there. Don't confuse the definition of "domain layer" defined in the Android official architecture guidance with other definitions you may have read elsewhere. There may be subtle but important differences.

同样的意思，Now in Android 的架构文档说得更直白：

> The official Android architecture is different from other architectures, such as "Clean Architecture". Concepts from other architectures may not apply here, or be applied in different ways.

后一句有确切的合并记录：PR #1304，2024 年 3 月 18 日提交、19 日合并，起因就是开头那个讨论。维护者在讨论区说「已经给文档补了一句」，第二天 PR 就合了。Android 文档里那句 note 的加入时间没有查到公开记录，只能确认它在 2026 年 11 月的快照里。

同一页还给了三条实操规则，都能在官方仓库里找到对应代码：

- 命名：`动词 + 名词（可选）+ UseCase`，例如 `FormatDateUseCase`、`GetLatestNewsWithAuthorsUseCase`。
- 调用：Kotlin 里可以用 `operator fun invoke()`，让实例像函数一样被调用。原文的措辞是 "you can"，不是 "you must"。
- 生命周期与线程：UseCase 没有自己的生命周期，不持有可变数据，每次注入都新建实例；必须 main-safe，阻塞操作自己挪到合适的线程。

还有一段讨论值得单独拎出来：要不要强制 UI 只能通过 domain 访问数据。官方的回答没有站队，只把利弊摆开。强制的好处是不让 UI 绕过 domain 里的逻辑（比如每次数据访问要打点）；坏处是「即使只是对 data 层的简单函数调用，你也得加一个用例，复杂度增加，收益很小」。结论是「只在需要时加」。这句话在 Now in Android 里执行得不算彻底：三个用例里两个在组合数据（`GetFollowableTopicsUseCase`、`GetSearchContentsUseCase`），第三个 `GetRecentSearchQueriesUseCase` 只是把调用转给 repository、顺手加了个默认条数。准则是一句话，落到代码里总有灰度。

### UI 层的那一半

Clean Architecture 的边界是编译期的，靠接口与 import 约束。Android 官方还加了一层运行期的约束：单向数据流。两者配合，边界才完整。

UI 层页面对状态的定义很硬：UI 是状态的视觉表现，状态不可变，UI 自己不能改状态。原文的警告是：

> Never modify the UI state in the UI directly unless the UI itself is the sole source of its data. Violating this principle results in multiple sources of truth for the same piece of information, leading to data inconsistencies and subtle bugs.

推荐页把这条落成了几条可检查的规则：

- ViewModel 只暴露一个名为 `uiState` 的属性；多块不相关的数据可以暴露多个，但要以 `uiState` 为默认形态。
- `uiState` 是 `StateFlow`；从其他层的数据流来时用 `stateIn` 加 `WhileSubscribed(5000)`，没有数据流时用 `MutableStateFlow` 加不可变暴露。
- 不要把事件从 ViewModel 发给 UI。事件在 ViewModel 里立刻处理，用处理结果引发状态更新。
- ViewModel 用在屏幕级；可复用组件用普通状态容器类，不用 ViewModel。
- ViewModel 不要持有 `Activity`、`Context`、`Resources`。

这几条看着像 UI 规范，其实是 Clean Architecture 在 Android 上的另一半。domain 与 data 之间靠接口隔开，UI 与 domain 之间靠状态单向流动隔开。只要 UI 能随手改状态，即使接口都在 domain，数据的信任方向也已经断了。

两个具体形状：NiA 的 `InterestsUiState` 是密封接口（`Loading`、`Interests`、`Empty`），`TasksUiState` 是带默认值的 data class（`items`、`isLoading`、`filteringUiInfo`、`userMessage`）。一个表达互斥状态，一个表达可并存状态，选择取决于屏幕需要什么，不是风格问题。

UDF 的收益在测试上也看得见：状态是纯数据，断言 `uiState.value` 就行，不需要驱动 UI。

![四种圆圈与三层架构的对照](/images/android-clean-architecture/02-two-diagrams.webp)

> 左边是 2012 年原文的四圈示意，右边是官方三层图。中间标了两处真正的差异：接口归属，以及 domain 是否可选。两张图其余部分是同一个意图的不同画法。

## 3. 官方仓库考古（一）：architecture-samples，一个没有 domain 的旗舰样本

先看三个仓库的分工，再逐个拆。

![三个官方仓库各管一段](/images/android-clean-architecture/03-repo-map.webp)

> `architecture-samples` 负责「怎么组织代码」，`nowinandroid` 负责「真实应用怎么分层与模块化」，`architecture-templates` 负责「新项目从哪个空壳开始」。三个仓库的 README 都写了「如果你想要的是另一个，请去另一个仓库」，分工是官方明说的。

`android/architecture-samples`，45,920 个星标，`main` 分支 119 个文件。README 自述得很克制：UI 用 Compose，单 Activity 加 Navigation Compose；每个屏幕一个 ViewModel；data 层一个 repository 加两个 data source（Room 与假远程）；Hilt 注入；Flow 与协程。它还专门写了一节 "What is it not"：不是模板，去 architecture-templates；不是 UI 样本，去 compose-samples；不是真实生产应用，去 nowinandroid。

**它没有 domain 层。** 目录里既没有 `domain/`，也没有任何 `UseCase` 类。有的是更朴素的一条路：

```text
app/src/main/java/com/example/android/architecture/blueprints/todoapp/
├─ data/
│  ├─ Task.kt                     external model，给其他层用
│  ├─ TaskRepository.kt           接口，13 个方法
│  ├─ DefaultTaskRepository.kt    @Singleton 实现
│  ├─ ModelMappingExt.kt          三种模型之间的六个映射方向
│  ├─ source/local/               LocalTask + Room DAO
│  └─ source/network/             NetworkTask + 假远程
├─ tasks/TasksViewModel.kt        直接注 TaskRepository
├─ tasks/TasksScreen.kt
└─ util/Async.kt                  Loading / Error / Success
```

下面几处细节值得看。

**三种模型分得很干净。** `data/Task.kt` 是给外部层用的模型，`data/source/local/LocalTask.kt` 是 Room 实体，`data/source/network/NetworkTask.kt` 是网络 DTO。`ModelMappingExt.kt` 开头的注释把这件事写死了：

```kotlin
/**
 * There are three model types:
 *
 * - Task: External model exposed to other layers in the architecture. Obtained using `toExternal`.
 * - NetworkTask: Internal model used to represent a task from the network. Obtained using `toNetwork`.
 * - LocalTask: Internal model used to represent a task stored locally in a database. Obtained using `toLocal`.
 */
```

这个文件 92 行，六个方向的扩展函数。`NetworkTask.toLocal()` 顺手做了字段改名：`shortDescription` 变成 `description`，`status == COMPLETE` 变成 `isCompleted`。这就是原文说的「跨边界换成内圈用着最方便的结构」，只不过这里的「内圈」不是 domain，是 data 层对外的 external model。

**接口和实现分开，但都在 data 里。** `TaskRepository` 是接口，读操作返回 `Flow`，写操作是 `suspend` 函数；`DefaultTaskRepository` 是 `@Singleton` 实现，构造器注入网络源、DAO、dispatcher 与 scope。写路径有个顺序：先写本地，再 `saveTasksToNetwork()`。本地是可信来源，网络是同步目标，这个顺序让离线可用。

**ViewModel 直接吃 repository。** `TasksViewModel` 注入的是 `TaskRepository`，不是 UseCase。它把任务流、筛选状态、loading、用户消息四条流 `combine` 成一个 `TasksUiState`，筛选逻辑 `filterTasks(tasks, type)` 就写在 ViewModel 里。严格 Clean Architecture 的视角看，这段业务逻辑漏进了 UI 层；官方的判断是，它是展示逻辑，不是业务规则，放在状态容器里合适。

**同步策略藏在 repository 里。** `DefaultTaskRepository.refresh()` 的做法很土：清空本地，再整体写入网络数据。注释自己承认这是 "one-way sync everything"，真实应用应该参考 offline-first 那一页。写操作先落本地，再用 `@ApplicationScope` 起一个不等结果的任务推给网络；失败被吞掉，注释里写着「a real app you'd handle the exception ... by exposing a networkStatus flow」。这些判断都在 repository 里，不在 ViewModel，也不在 UseCase（它不存在）。data 层之所以被官方定义为「包含业务逻辑」，看这个类就明白：同步顺序、冲突处理、失败降级，都是业务决策。

**错误是 UI 状态，不是返回值。** repository 的读只返回 `Flow<List<Task>>`，没有包 `Result`。ViewModel 用 `catch` 把异常转成 `Async.Error`，再映射成 `TasksUiState.userMessage`。这套做法把「错误怎么呈现」留给了 UI 层，data 层只负责抛。对比很多 Clean Architecture 模板会在用例层包一层 `Result<T>`，两者的差别不在对错，在错误发生时谁有权决定下一步。

`shared-test` 模块里还躺着 `FakeTaskRepository`、`FakeTaskDao`、`FakeNetworkDataSource`、`MainCoroutineRule`，`test` 与 `androidTest` 共用。这是官方对「接口边界值不值」的实际回答：值得，所以 fake 能作为一等公民单独发一个模块，而不是某个测试类里的内部类。

### 顺带看模板仓库

`architecture-templates` 的 `main` 分支只有 7 个文件，因为代码放在 `base` 与 `multimodule` 两个分支里。README 把分工写得很清楚：模板给新项目用，不是教学样本。

`base` 分支 58 个文件，是一个单模块应用：`data/MyModelRepository.kt` 里接口与 `DefaultMyModelRepository` 同文件，`data/local/database/` 放 Room，`ui/mymodel/` 放 Screen 与 ViewModel，`ui/theme/` 放主题。没有 domain，没有 external model，repository 直接把 Entity 映射成 `String`。

这是官方对「新项目默认长什么样」的回答：两层、单模块、接口与实现同文件。需要多模块时用 `multimodule` 分支（81 个文件），切分方式就是 `:core:model`、`:core:data`、`:feature:*` 那一套。仓库还带一个 `customizer.sh`，把包名、类型名、应用名一次性替换掉，省得新建项目后手工改名。

三个仓库放在一起看，分工是这样：`architecture-templates` 是起点，`nowinandroid` 是终点，`architecture-samples` 是两者之间的对照实验，专门用来展示「没有 domain 也能把边界做对」。

## 4. 官方仓库考古（二）：nowinandroid，模块图就是依赖规则

`android/nowinandroid`，22,149 个星标，715 个文件，三十多个 Gradle 模块。它比 samples 大一个量级，也正好用来观察「有 domain 的时候官方怎么排」。

`settings.gradle.kts` 的 include 列表就是一张架构图：

```kotlin
include(":app")
include(":core:data")
include(":core:database")
include(":core:domain")
include(":core:model")
include(":core:network")
include(":core:ui")
// ... 其余 core 模块省略
include(":feature:foryou:api")
include(":feature:foryou:impl")
include(":feature:interests:api")
include(":feature:interests:impl")
// ... 其余 feature 省略
```

`core/domain/README.md` 里有一张自动生成的 Mermaid 依赖图，关键几行：

```text
:core:domain --> :core:data
:core:domain --> :core:model
:core:data  --> :core:database
:core:data  --> :core:network
:core:database --> :core:model
:core:network  --> :core:model
```

`core/domain/build.gradle.kts` 把这件事又写了一遍：

```kotlin
dependencies {
    api(projects.core.data)
    api(projects.core.model)
    implementation(libs.javax.inject)
    testImplementation(projects.core.testing)
}
```

**domain 依赖 data。** 这是与 Clean Architecture 最刺眼的一处不同。社区模板里 `UserRepository` 接口在 domain、实现 `UserDataRepository` 在 data，边是 data → domain；NiA 里 `NewsRepository` 接口在 `core/data`，边是 domain → data。同一个名字，两条相反的箭头。

`core/domain` 里一共三个文件，三个 UseCase：

```text
core/domain/src/main/kotlin/com/google/samples/apps/nowinandroid/core/domain/
├─ GetFollowableTopicsUseCase.kt
├─ GetRecentSearchQueriesUseCase.kt
└─ GetSearchContentsUseCase.kt
```

`GetFollowableTopicsUseCase` 的全貌（去掉注释与排序枚举）：

```kotlin
class GetFollowableTopicsUseCase @Inject constructor(
    private val topicsRepository: TopicsRepository,
    private val userDataRepository: UserDataRepository,
) {
    operator fun invoke(sortBy: TopicSortField = NONE): Flow<List<FollowableTopic>> = combine(
        userDataRepository.userData,
        topicsRepository.getTopics(),
    ) { userData, topics ->
        val followedTopics = topics.map { topic ->
            FollowableTopic(topic = topic, isFollowed = topic.id in userData.followedTopics)
        }
        when (sortBy) {
            NAME -> followedTopics.sortedBy { it.topic.name }
            else -> followedTopics
        }
    }
}
```

它做的事情，正好是官方 domain 页举的第一个例子：combine 多个 repository。两个 repository、一条 `combine`、一个 `Flow`，构造函数注入，没有一个 Android 类。另一个 `GetSearchContentsUseCase` 也是同一个模式，把搜索仓库的结果与用户数据合成 `UserSearchResult`。

接口本身很短：

```kotlin
interface NewsRepository : Syncable {
    fun getNewsResources(
        query: NewsResourceQuery = NewsResourceQuery(
            filterTopicIds = null,
            filterNewsIds = null,
        ),
    ): Flow<List<NewsResource>>
}
```

实现是 `internal class OfflineFirstNewsRepository`，类注释第一句：「Disk storage backed implementation of the [NewsRepository]. Reads are exclusively from local storage to support offline access.」读路径只有两行：

```kotlin
override fun getNewsResources(query: NewsResourceQuery): Flow<List<NewsResource>> =
    newsResourceDao.getNewsResources(...)
        .map { it.map(PopulatedNewsResource::asExternalModel) }
```

写路径更值得看。`syncWith()` 先从网络拉变更列表，再分批（`SYNC_BATCH_SIZE = 40`）把网络数据 upsert 进 Room；读的人根本不知道网络存在。这是官方文档说的 source of truth，也是 `OfflineFirst` 这个前缀的含义：本地数据库是唯一可信来源，网络只负责往里灌数据。

同步这件事在 NiA 里被抽成了一套小机制：

```kotlin
interface Syncable {
    suspend fun syncWith(synchronizer: Synchronizer): Boolean
}

suspend fun Synchronizer.changeListSync(
    versionReader: (ChangeListVersions) -> Int,
    changeListFetcher: suspend (Int) -> List<NetworkChangeList>,
    versionUpdater: ChangeListVersions.(Int) -> ChangeListVersions,
    modelDeleter: suspend (List<String>) -> Unit,
    modelUpdater: suspend (List<String>) -> Unit,
) = suspendRunCatching { /* 拉变更、删、更新、写回版本 */ }.isSuccess
```

`changeListSync` 的注释用 git 打比方：先 `git fetch` 拿变更列表，再 `git pull` 拉具体数据，最后更新本地 HEAD。调度交给 `:sync:work` 里的 `SyncWorker`，失败按指数退避重试。

这段代码回答了「业务逻辑到底在哪一层」这个争论。同步算法是业务逻辑，它在 data；domain 层的三个用例没有一行涉及同步。官方把 data 层定义为「包含应用的绝大部分业务逻辑」；这类代码就是那句话的注脚。

模型三层齐全，而且归属分得很清楚：

- `core/network/model/NetworkNewsResource.kt`：网络 DTO，只被 network 模块认识。
- `core/database/model/NewsResourceEntity.kt`：Room `@Entity(tableName = "news_resources")`，同文件里带 `asExternalModel()`。
- `core/model/data/NewsResource.kt`：注释写着「External data layer representation」，模块是纯 JVM 库，只依赖 `kotlinx-datetime`。
- `core/data/model/NewsResource.kt`：`NetworkNewsResource.asEntity()` 与 `asExternalModel(topics)` 两个方向的映射。

映射函数散在各个模块里，贴着各自的数据模型放：网络到实体、网络到外部模型的映射在 data，实体到外部模型（含 topics 填充）的映射在 database。哪一层认识哪种模型，看文件位置就知道。

UI 层这边，`InterestsViewModel` 是标准的 UDF 写法：

```kotlin
val uiState: StateFlow<InterestsUiState> = combine(
    selectedTopicId,
    getFollowableTopics(sortBy = TopicSortField.NAME),
    InterestsUiState::Interests,
).stateIn(
    scope = viewModelScope,
    started = SharingStarted.WhileSubscribed(5_000),
    initialValue = InterestsUiState.Loading,
)

fun followTopic(followedTopicId: String, followed: Boolean) {
    viewModelScope.launch {
        userDataRepository.setTopicIdFollowed(followedTopicId, followed)
    }
}
```

读走 UseCase，写直接调 repository。这不是偷懒，NiA 的架构文档写明了：domain 层「does not (for now) contain any use cases for event handling」，事件由 UI 层直接调 repository 方法处理。

所以 NiA 的排法是：有 domain，但 domain 只放组合与转换的用例；接口在 data，domain 依赖它；最稳定的是 `core:model`（纯 JVM，谁都能依赖），不是 use case；事件不走 domain。它满足「依赖单向」，放弃「内层拥有契约」。

![Now in Android 的简化模块依赖图](/images/android-clean-architecture/04-module-graph.webp)

> 图里把三十多个模块压成 12 个。最粗的那条橙边是 `domain → data`，Clean Architecture 会把它画反；`core:model` 在最下层，被 database、network、domain 同时依赖，是它在官方体系里承担「实体」角色的证据。

顺带记一笔文档与代码的时差：`docs/ArchitectureLearningJourney.md` 的示例小节还提到 `GetUserNewsResourcesUseCase`，抓取时点的 `core/domain` 里已经没有这个类了。文档落后于代码是常态，引用类名时以仓库为准，引用原则时以文档为准。

## 5. 差异清单：两种排法到底差在哪

把上面的代码与社区模板叠在一起，差异只有四处，但每一处都会改变模块图。

表：两种排法的四处差异

| 差异点 | Clean Architecture | Android 官方 |
|---|---|---|
| 接口放哪 | domain 模块 | data 模块 |
| domain 是否必需 | 必需 | 可选 |
| UI 能否直接依赖 data | 严格派不允许 | 允许，两层起步 |
| 跨边界的数据 | 用例的输入输出 | external model（core:model） |

四处里最要命的是第一处。接口放 data，data 就不依赖任何其他层，于是 domain 可以依赖 data，UI 可以依赖 data，箭头全部朝一个方向；接口放 domain，data 必须依赖 domain，箭头反过来，换来的是「内层拥有契约」。

dturner 在讨论里把这条讲得很直：官方架构「easier to grasp from a conceptual level, simply because the dependency arrows all go the same way」。他也承认这只是取舍，不是高下：

> as long as you are actually splitting interfaces and implementations, whether that's: within the same module (which is what we do in NiA e.g. :core:data), separate api and impl modules (good suggestion) or in a domain module (Clean arch). it's actually not that important.

他同时给了 Clean Architecture 三条优点，写得公道，值得原样抄下来：

> Easier to change business logic. Clear encapsulation of this logic from the outset. No business logic in UI or data layers. In Android apps strictly following Clean Architecture, the business logic is usually contained in plain JVM library modules (which have no Android dependency). This can be useful in cross-platform apps.

这三条解释了为什么 CA 在跨端团队里仍然流行。业务规则放进纯 JVM 模块，可以被 Android、后端、iOS 侧一起复用，这不是审美偏好，是「接口放 domain」换来的真实收益。

讨论里还有一种折中方案，是把接口拆成 `data-api` 模块：接口和模型放 `data-api`，实现放 `data-impl`，于是 `domain → data-api`，`data-impl → data-api`，既保持单向，又让内层拥有契约。dturner 对它的评价是「good suggestion」。这个方案多出来的成本是模块数量与构建配置，官方 modularization 文档里有一整节讲 api/impl 拆分，连按 build variant 换实现的写法都给了。所以「官方反对依赖倒置」这个说法不成立，官方只是把依赖倒置放到了模块一级，而不是层一级。

## 6. 装配：接口归谁，DI 说了算

模块图回答「接口放在哪个模块」，代码还要回答「谁把实现塞进接口」。后一件事由 DI 容器做。

NiA 的 `core/data/di/DataModule.kt` 是全部答案的浓缩：

```kotlin
@Module
@InstallIn(SingletonComponent::class)
abstract class DataModule {

    @Binds
    internal abstract fun bindsNewsResourceRepository(
        newsRepository: OfflineFirstNewsRepository,
    ): NewsRepository

    // ... 其余六个 repository 与 monitor 的绑定
}
```

三处细节值得留意。用 `@Binds` 而不是 `@Provides`，因为这个绑定没有构造逻辑，只是把实现类型映射到接口类型，注解处理器在编译期生成工厂，运行时零开销。绑定函数标了 `internal`，装配细节不外泄，模块外只看得见 `NewsRepository`。类是 `abstract class`，因为 `@Binds` 要求抽象方法。

于是依赖图变成一条链：`GetFollowableTopicsUseCase` 要 `TopicsRepository`，Hilt 找到 `OfflineFirstTopicsRepository` 塞进去。UseCase 的构造器上写的是接口，运行时拿到实现。这才是依赖倒置的实际落点：箭头画向哪边只是结果，真正决定它的是「谁负责 new」。

Clean Architecture 里这套绑定通常写成 domain 模块里的 `RepositoryModule`：接口在 domain，实现在 data，Hilt 模块放 app 或 data。位置不同，机制一样。所以两套排法的差别可以再精确一点：差别不在「用不用依赖倒置」，在「接口归谁」。接口归谁，决定了绑定写在哪一层。

手动 DI 同样成立。官方 DI 页把 DI 定义为「把依赖作为参数传入」，Hilt 是项目变复杂后的选择；推荐页给的门槛是：有多个含 ViewModel 的屏幕、用 WorkManager、需要按返回栈限定 ViewModel 时才值得上 Hilt。小项目用手写容器加工厂，模块图一样干净，构建时间更短。

一段提醒：DI 容器会让装配关系从类型系统里消失一部分，构造器上只写接口，谁提供实现要看模块。Hilt 好在有编译期校验，但如果你在 `@Provides` 里写分支逻辑（按 build type 返回不同实现），测试与生产的差异就从模块图转移进了容器。官方 modularization patterns 推荐用 build variant 依赖而不是运行时分支，理由就在这里：

```kotlin
releaseImplementation(project(":database:impl:firestore"))
debugImplementation(project(":database:impl:room"))
androidTestImplementation(project(":database:impl:mock"))
```

差异留在构建系统里，`dependencies` 任务能看见，Review 时也能看见。

## 7. 一次读请求的完整路径

抽象讲完，走一遍真实代码。用 NiA 的 Interests 屏，从点击到像素。

![一次读请求穿过四层](/images/android-clean-architecture/05-request-path.webp)

> 图里横向是参与者，纵向是调用顺序。每一跳换一次类型：Room 实体、external model、用例产物、UI 状态；实线是调用，虚线是回流。

1. Compose 侧拿到一个 `StateFlow<InterestsUiState>`，用 `collectAsStateWithLifecycle()` 订阅。
2. `InterestsViewModel` 把两条流（选中 topic、UseCase 返回的 `Flow<List<FollowableTopic>>`）用 `combine` 加 `InterestsUiState::Interests` 合成一个，再用 `stateIn` 变成热流，`WhileSubscribed(5_000)` 表示没有订阅者五秒后停。
3. UseCase 把 `UserDataRepository.userData` 与 `TopicsRepository.getTopics()` `combine`，给每个 topic 补上 `isFollowed`。
4. `TopicsRepository` 是接口，实现在 `core/data`：读 `TopicDao` 的 Flow，`map` 成 external model。
5. `TopicDao` 的 SQL 返回 `TopicEntity`，只有 `:core:database` 认识这个类型。
6. 回到 UI，`InterestsUiState` 是密封接口，`Loading`、`Interests`、`Empty` 三个状态分别渲染。

这条链上出现了四个类型，三次边界：

表：一次读请求里跨边界的数据

| 边界 | 流出类型 | 流入类型 | 谁做转换 |
|---|---|---|---|
| database → data | `TopicEntity` | `Topic` | `asExternalModel()` |
| data → domain | `Topic` | `FollowableTopic` | UseCase 里的 `combine` |
| domain → UI | `FollowableTopic` | `InterestsUiState` | ViewModel 的 `stateIn` |

Clean Architecture 的第三条约束（跨边界换形状）在这条链上是成立的，每一跳都在换类型，没有把 Room 实体递给 ViewModel。不成立的是「边界由内层定义」：`TopicsRepository` 这个接口在 data，由 data 定义规则，domain 照着用。

写路径短得多。`followTopic()` 直接调 `userDataRepository.setTopicIdFollowed()`，写进 DataStore，Room 那边的 Flow 不动。没有 UseCase，没有事务脚本。官方文档说 domain 只在「复杂逻辑或复用逻辑」时需要，这条路径就是「不需要」的样子。

## 8. 边界怎么变成编译器能检查的东西

依赖规则如果只写在文档里，半年后一定被绕过。Android 官方给的执法工具是 Gradle 模块，加两条 Kotlin 可见性规则。

![用模块与可见性把边界钉住](/images/android-clean-architecture/06-boundary.webp)

> 图里三条边分别是 `api`、`implementation`、`internal`。红色那条是被 CI 拦下的非法依赖：feature 绕过 data 直接依赖 network。

**模块即边界。** 官方 modularization 文档列了模块类型，也解释了 `api` 与 `implementation` 的区别：`api` 把依赖传递给消费者，`implementation` 不传。`core/domain/build.gradle.kts` 里 `api(projects.core.data)` 是有意的，domain 的公开签名里出现了 data 的类型，必须传递；`implementation(libs.javax.inject)` 也是有意为之，`@Inject` 不该泄漏给上层。

**`internal` 关门。** `OfflineFirstNewsRepository` 是 `internal class`，模块外看不见，只能通过 `NewsRepository` 接口使用。官方 modularization 文档的建议原话是「expose as little as possible」，「prefer implementation over api」。

**feature 拆 api/impl。** NiA 的 `feature:interests:api` 只有导航 key 与路由，`impl` 里才是屏幕与 ViewModel；`app` 依赖每个 `impl` 负责装配，feature 之间只依赖对方的 `api`。这是模块级的依赖倒置。第 6 节那段 `releaseImplementation` 是同一思路的另一种用法：实现随构建类型切换，消费者始终只依赖抽象。

dturner 的说法是：依赖倒置仍然在用，只是「applied at a module/object level, rather than at an architectural layer level」。

**CI 检查。** 文档没给现成脚本，但可以写一个几十行的 Gradle 任务，把「domain 不许碰 Android 与网络库」变成构建失败。下面是一个能跑的最小版本：

```kotlin
// core/domain/build.gradle.kts
val checkDomainBoundary by tasks.registering {
    val classpath = configurations.named("releaseCompileClasspath")
    doLast {
        classpath.get().incoming.resolutionResult.allComponents
            .mapNotNull { it.moduleVersion?.group }
            .filter { group ->
                group.startsWith("androidx.") || group.startsWith("com.squareup.retrofit2")
            }
            .distinct()
            .forEach { group -> error(":core:domain 不允许依赖 $group") }
    }
}

tasks.named("check") { dependsOn(checkDomainBoundary) }
```

把它挂到 `check` 上，CI 跑单测时就会先跑边界检查。同样的写法可以检查 feature api 模块、可以检查有没有模块误用 `api(...)`。这几条检查加起来不到一百行，收益是把架构评审的一部分交给编译器。

## 9. 测试：这条边界值钱的地方

![有接口边界与没有接口边界的测试](/images/android-clean-architecture/07-test-seam.webp)

> 左边是 ViewModel 直接构造 Retrofit 与 Room 的情形，测试要么上 Robolectric，要么 mock 静态；右边是 ViewModel 依赖接口，测试塞一个 fake，纯 JVM 跑完。

官方对测试替身的立场写在 test doubles 那一页：fake 不需要 mock 框架、轻量，原文是「They are preferred」。理由不是风格，是这一句：

> When tests have no control over the creation of the systems under test, replacing components for test doubles becomes more involved and requires the architecture of your app to follow a testable design.

翻译成直白的话：能不能塞 fake，取决于你的类是不是通过构造器拿依赖。这是架构问题，不是测试工具问题。

NiA 的 README 把这句话执行得更彻底：

> In tests, Now in Android notably does not use any mocking libraries. Instead, the production implementations can be replaced with test doubles using Hilt's testing APIs ... This results in less brittle tests that may exercise more production code, instead of just verifying specific calls against mocks.

`core/domain` 的测试是最干净的例子：

```kotlin
class GetFollowableTopicsUseCaseTest {
    @get:Rule val mainDispatcherRule = MainDispatcherRule()

    private val topicsRepository = TestTopicsRepository()
    private val userDataRepository = TestUserDataRepository()
    private val useCase = GetFollowableTopicsUseCase(topicsRepository, userDataRepository)

    @Test
    fun whenNoParams_followableTopicsAreReturnedWithNoSorting() = runTest {
        val followableTopics = useCase()
        topicsRepository.sendTopics(testTopics)
        userDataRepository.setFollowedTopicIds(setOf(testTopics[0].id, testTopics[2].id))
        assertEquals(
            listOf(
                FollowableTopic(testTopics[0], true),
                FollowableTopic(testTopics[1], false),
                FollowableTopic(testTopics[2], true),
            ),
            followableTopics.first(),
        )
    }
}
```

没有 Robolectric，没有 Hilt，没有 mockk。一个构造器、两个 fake、`runTest`，断言的是输出而不是调用次数。fake 里的 `sendTopics` 与 `setFollowedTopicIds` 是测试钩子，用来把状态推到想要的组合。

`architecture-samples` 的组织方式更值得抄：`shared-test` 是一个独立模块，`FakeTaskRepository`、`FakeTaskDao`、`FakeNetworkDataSource` 都在里面，单元测试与仪器测试都依赖它。fake 在这里是产品代码，可以跨模块复用，测试文件里的内部类装不下它。

data 层的测试同样不依赖设备。NiA 的 `core/data/src/test` 里有 `TestNewsResourceDao`、`TestNiaNetworkDataSource`、`TestSynchronizer`：DAO 与网络源都换成内存实现，同步逻辑在 JVM 上跑。这一层最难测的从来不是逻辑，是依赖；把依赖换成 fake，逻辑就露出来了。

官方推荐页给了「最低测试配置」，按层拆开看是这样：

表：每一层该测什么

| 层 | 测什么 | 用什么 |
|---|---|---|
| domain | 组合、排序、分支 | 纯 JVM + fake repository |
| data | 映射、同步、DAO 与网络契约 | 内存 DAO、假网络源、TestDispatcher |
| UI | 状态产出、事件处理 | ViewModel 单测 + Compose 测试 |

表格里没有「集成测试」这一行。它当然重要，只是它测的是层与层的接缝，替代不了层内测试。官方推荐页把导航测试与 Macrobenchmark 单列，也是同一个意思：不同的问题用不同的尺子。

反过来看没有边界的情形：ViewModel 里直接 `Retrofit.create()`、直接 `Room.databaseBuilder()`，测试要么起 Robolectric（慢），要么 mock 静态方法（脆）。这不是测试写得不好，是类没有留下替换的口子。

一句诚实的限制：接口边界只保证「可替换」，不保证「测得对」。测试里写 `verify(repo).getTopics()` 这种断言，即使接口在，测的也是实现细节，重构一次就红。官方推荐的 fake 加行为断言，才让边界真正兑现成价值。

## 10. 代价清单

![三层架构的成本随项目形状变化](/images/android-clean-architecture/08-cost.webp)

> 横轴是业务逻辑的复杂度与复用度，纵轴是净收益。三条线分别是两层、加 domain、加 domain 与多模块。零线以下那段，是引入结构后先付出的成本；交点位置由团队与业务决定，没有固定阈值。

Clean Architecture 的收益是改业务逻辑容易、边界清楚、可以脱离 Android 测；成本是四样东西。

**模块与构建。** 官方 modularization 文档自己列了三个坑：太细碎，每个模块都有构建配置与样板；太粗，又变成单体；太复杂，「It doesn't always make sense to modularize your project」。NiA 有三十多个模块，靠 `build-logic` 里的 convention plugins 才没失控。一个五人的团队照抄这个结构，先花在构建上的时间可能比省下来的多。

**映射开销。** samples 里的 `ModelMappingExt.kt` 是 92 行，六个方向。字段一改，DTO、Entity、external model 三处加映射。Clean Architecture 里这个成本同样存在，只是集中在 mapper 层。官方的做法是「复杂应用才为每层建模型」，推荐页把这条的优先级标成「建议」，措辞是「在复杂应用里为每层创建模型」；反过来说，简单应用不必为每层造一个类。

**UseCase 膨胀。** 最典型的翻车是「每个 repository 方法配一个 UseCase」。NiA 自己出过这种事：`GetSearchContentsCountUseCase` 被维护者在讨论里点名是「useless proxy class」，随后开了 issue #1283，要求改成直接调 repository 接口。今天 `core/domain` 只剩三个用例，被点名那个已经删掉；但 `GetRecentSearchQueriesUseCase` 仍然是一次转发，只加了个默认条数。这条线官方也没划得很死，靠每次具体情况判断。

**装配与认知。** domain 要接进 Hilt，每个 UseCase 一个构造器；新人要理解「什么时候该有 UseCase」，比理解「三层目录」难。dturner 的迁移实验说明了机械成本：把接口从 data 挪到 domain，大约一小时（PR #1277，标题写着 `[DO NOT MERGE]`，三天后关闭）。但那一小时挪的是接口，挪不了已经被写进 ViewModel 的业务逻辑；那部分要重新设计。

![要不要引入 domain 的判据](/images/android-clean-architecture/09-decision.webp)

> 图里四个问题对应四种信号。前三个回答「是」，就值得一个 UseCase；只回答最后一个「是」，说明它只是个转发。

判断要不要 domain，用四个具体信号，比「团队大小」这种模糊指标可靠：

- 同一段业务逻辑被两个以上 ViewModel 各写一遍；
- 一个屏幕要 combine 三个以上 repository；
- 这段逻辑需要脱离 Android 环境做纯 JVM 单元测试；
- 同一份逻辑要给 Wear、TV 或 KMP 复用。

四条里一条都不占，两层就够。官方 domain 页给的是同一个判据，只是措辞客气：「use it only when needed」。

还有一个判断维度常被忽略：交付形态。如果业务逻辑要同时供手机、Wear、TV 或 KMP 共享，domain 模块的价值会跳一级，因为它可以做成不依赖 Android 的纯 JVM 模块，iOS 与后端也能用同一份规则。dturner 把这条列为 CA 的优点，原话是「plain JVM library modules (which have no Android dependency) ... can be useful in cross-platform apps」。反过来，只有一个 Android 客户端、业务规则主要是表单校验与列表筛选时，把 domain 抽出来只是给每个 CRUD 加一层壳。

迁移也不要一步到位。从两层走到三层，比较稳的顺序是：先把 external model 与 repository 接口从 UI 里抽出来，这一步不改模块，只改文件边界；再给需要组合的逻辑建 UseCase，放在 data 或 ui 旁边都可以；等 UseCase 多到值得单独开模块，再切 `core:domain` 并调整依赖。反过来，先建一个空的 domain 模块再往里填，最常见的结局是它变成第二个 data。

## 11. 常见误读

按事故现场写，每条给一个可验证的反例。

**把 Clean Architecture 当目录模板。** 反例：`architecture-templates` 的 `base` 分支只有 58 个文件，`data/MyModelRepository.kt` 一个文件里同时放接口和 `DefaultMyModelRepository` 实现，没有 domain。官方认为这是一个合格的起点。三个目录不是规则，依赖方向才是。

**把 domain 写成第二个 data。** 反例：`GetSearchContentsCountUseCase`（issue #1283）。判断方法很简单：去掉这个类，把实现内联回调用点，如果代码更短且没有重复，它就不该存在。

**把 Entity 当数据库实体。** Clean Architecture 的 Entity 是最内层的业务对象，最不容易变；Android 的 `@Entity` 是 Room 的表结构。NiA 把两者分成 `NewsResource` 与 `NewsResourceEntity`，samples 分成 `Task` 与 `LocalTask`。混用一个类，一次数据库迁移会直接改到业务模型。

**把「不依赖框架」理解成「不能用 androidx」。** 官方推荐页限制的是 ViewModel 不要持有 `Activity`、`Context`、`Resources`，不是「domain 不能用协程」。`core:domain` 用了 `kotlinx-coroutines` 与 `javax.inject`，没有用 `androidx.*`。依赖语言与标准库，和依赖平台框架，是两件事。

**把模块化当架构。** 切了三十个模块，feature 之间互相 `implementation`，依赖图变成网状，比单模块更难改。模块化是执法工具，不是架构本身。先定依赖方向，再决定切几刀。

**把「官方没提 Clean Architecture」当成「官方反对」。** 在我翻过的这几页官方文档里，只有 domain 页提了一次，还是提醒定义差异；dturner 在讨论里明确列了 CA 的三条优点，还亲手做了一小时的迁移实验。准确的说法是：官方不把它当默认结构，但承认它在特定场景（跨端共享业务逻辑、业务规则复杂且长期演进）更合适。

**把控制流方向当成依赖方向。** Clean Architecture 里两者经常相反：用例调用 `UserRepository` 接口，控制流向外，源码依赖向内。官方排法里两者同向：UseCase 调用 data 的接口，依赖也指向 data。这不是谁画错了，是取舍不同，一个优先「内层拥有契约」，一个优先「箭头一致、好理解」。判断一个类属于哪一层，看它 import 谁，不看它被谁调用。

**把 UseCase 当事务边界。** Clean Architecture 的用例可以编排事务流程，但在 Android 上，数据库事务属于 DAO（Room 的 `@Transaction`），repository 负责顺序，UseCase 不碰。NiA 的写路径直接调 repository，没有 UseCase 参与，就是这个分工。把跨表写入塞进 UseCase，会让它依赖 DAO，反而把边界弄破。

**把 `invoke()` 当必须。** 官方 domain 页写的是「you can make use case class instances callable as functions」，是可选语法糖。NiA 用了 `operator fun invoke`，`architecture-samples` 里根本没有 UseCase。

## 12. 尾声：你选的是哪一层不可变

回到 2024 年那个讨论。争到最后，双方其实在同一个点上达成了一致：接口与实现分开，比接口放在哪个模块更重要；而「放在哪个模块」取决于你希望哪一层成为不可变的中心。

官方把 `core:model` 与 data 层当作中心。模型是纯 JVM 的，data 不依赖任何层，所以换数据库、换网络库、加一个 Wear 端，都不牵动上层。社区模板把 use case 当作中心。接口在 domain，data 实现它，所以业务规则变化时，改动被关在 domain 里，data 与 UI 不动。

两种都能活。真正会出事的是第三种：目录按 Clean Architecture 摆，依赖按「能跑就行」连。domain 里 import 了 Retrofit，ViewModel 里 new 了 Room 数据库，模块图看起来像样，编译器什么都不拦。

如果只记一件事：Clean Architecture 在 Android 上的分歧，不在「要不要分层」，在「repository 接口归谁」。这个选择决定了模块图的箭头朝哪边，也决定你下次换网络库时要改几个模块。

### 如果明天就要动手

按这个顺序改，成本从低到高，每一步都能单独停下来：

1. 先画出现在的依赖图。`./gradlew projects` 看模块清单，抽几个关键模块跑 `dependencies`，或者直接用 Android Studio 的 Module Dependencies 视图。重点找 feature 是否直接依赖了 network 或 database。
2. 把 repository 接口从实现旁边拆出来。同一个模块、同一个包都行，先只改类型，把 ViewModel 的构造器参数换成接口。行为不变，测试应该全绿。
3. 给接口写一个 fake，挑一个 ViewModel 或一段组合逻辑，在 JVM 上测通。测试卡住的地方，通常就是你真正的业务逻辑藏在哪。
4. 只有当第 10 节那四个信号出现时才加 UseCase。加的时候先放在 ui 或 data 旁边，别急着开模块。
5. 模块化最后做。依赖方向稳定之后再切，切完把第 8 节那个 `checkDomainBoundary` 任务挂到 CI 上。

### 一份阅读顺序

真要读完这些材料，按这个顺序，从抽象到具体：

1. `developer.android.com/topic/architecture`，只看图 1 与图注，记住箭头是依赖。
2. 同站 `domain-layer` 页，读第一段与那句 note，知道官方在跟谁划清界限。
3. 同站 `data-layer` 页的 Source of truth 与 Expose APIs 两节。
4. `nowinandroid/docs/ArchitectureLearningJourney.md`，读开头的三层定义与那句 note。
5. `nowinandroid/settings.gradle.kts` 与 `core/domain/README.md` 的依赖图，看箭头怎么走。
6. `core/domain` 的三个 UseCase，再读 `core/data` 的 `NewsRepository` 与 `OfflineFirstNewsRepository`，看读写两条路径。
7. `architecture-samples` 的 `ModelMappingExt.kt`、`Async.kt`、`TasksViewModel.kt`，看没有 domain 时怎么组织。
8. `architecture-templates` 的 `base` 分支，58 个文件，看官方给新项目的最小结构。
9. 最后读 Discussion #1273 与 PR #1277，看两套排法之间的迁移成本到底是多少。

读完这些，再看任何一份「Clean Architecture 模板」，你都能在三分钟内回答三个问题：接口在哪、domain 是否必须、UI 能不能直接依赖 data。答案不同，模板就不同；答案含混，那份模板大概率只是把目录名抄对了。

## 附：两套词汇对照

表：Clean Architecture 与 Android 官方架构的术语对照

| Clean Architecture | Android 官方 | 在代码里长什么样 |
|---|---|---|
| Entity | external model | `NewsResource`、`Task`，纯 Kotlin data class |
| Use Case | domain layer / use case | `GetFollowableTopicsUseCase`，`operator fun invoke` |
| Repository（接口） | repository（接口，在 data） | `NewsRepository`、`TaskRepository` |
| Interface Adapter | mapper / ViewModel | `asExternalModel()`、`InterestsUiState` |
| Frameworks & Drivers | data source / UI 框架 | `NewsResourceDao`、`RetrofitNiaNetwork`、Compose |
| Dependency Rule | 层间单向依赖 + 模块边界 | `:core:domain → :core:data`、`implementation`、`internal` |

## 附：仓库速查

表：文中引用的官方仓库（星标为 2026-11-29 抓取）

| 仓库 | 星标 | 读什么 |
|---|---|---|
| architecture-samples | 45.9k | `data/`、`ModelMappingExt.kt`、`TasksViewModel.kt`、`shared-test/` |
| nowinandroid | 22.1k | `settings.gradle.kts`、`core:domain`、`core:data`、`core:model`、`docs/` |
| architecture-templates | 3.2k | `base` 分支的 58 个文件、`multimodule` 分支 |
| compose-samples | 23.6k | UI 与状态管理，不负责架构分层 |

## 参考资料

- [Android 官方：应用架构指南](https://developer.android.com/topic/architecture)
- [Android 官方：架构建议](https://developer.android.com/topic/architecture/recommendations)
- [Android 官方：domain 层（网域层）](https://developer.android.com/topic/architecture/domain-layer)
- [Android 官方：数据层](https://developer.android.com/topic/architecture/data-layer)
- [Android 官方：界面层](https://developer.android.com/topic/architecture/ui-layer)
- [Android 官方：模块化](https://developer.android.com/topic/modularization)
- [Android 官方：模块化模式](https://developer.android.com/topic/modularization/patterns)
- [Android 官方：依赖项注入](https://developer.android.com/training/dependency-injection)
- [Android 官方：测试替身](https://developer.android.com/training/testing/fundamentals/test-doubles)
- [Now in Android：架构学习路线](https://github.com/android/nowinandroid/blob/main/docs/ArchitectureLearningJourney.md)
- [Now in Android：Discussion #1273](https://github.com/android/nowinandroid/discussions/1273)
- [Now in Android：PR #1277（Clean architecture experiment）](https://github.com/android/nowinandroid/pull/1277)
- [Now in Android：issue #1283（GetSearchContentsCountUseCase should not exist）](https://github.com/android/nowinandroid/issues/1283)
- [Now in Android：PR #1304（文档补丁）](https://github.com/android/nowinandroid/pull/1304)
- [Architecture Samples](https://github.com/android/architecture-samples)
- [Architecture Templates（base 分支）](https://github.com/android/architecture-templates/tree/base)
- [Robert C. Martin：The Clean Architecture（2012-08-13）](https://blog.cleancoder.com/uncle-bob/2012/08/13/the-clean-architecture.html)
- [android10/Android-CleanArchitecture（2014）](https://github.com/android10/Android-CleanArchitecture)
