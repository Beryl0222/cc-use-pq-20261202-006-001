# 薄膜双光路线扫工作台

工艺人员用同一段薄膜的直射与斜射相机读数定位划痕，并核对每个报警的测量来源。程序在 CPU 上离线运行。验收使用本地合成读数。

## 运行

使用 Node.js 22.16 以上的 22 系列和锁定依赖。

- `npm run build` 编译程序。
- `npm test` 检查输入边界、数值和完整工作流程。
- `npm run acceptance` 通过独立服务进程重放合成线扫，核对亮划痕、暗划痕和眩光。
- `PORT=8080 FILM_DB=./film.sqlite npm start` 启动仅监听回环地址的工作台。`FILM_DB` 缺省时使用内存库。
- `npm run inspect -- --help` 查看离线命令。跨命令保留记录时传同一个 `--db` 路径。

## 数据与坐标

标定的顶层字段为 `id,width,stride,maximumRows,cameras,background,fusion,filters`。每台相机声明光路、横向起点和列间距、纵向固定编码偏移、可信度及原始计数上下限。每列记录暗场、平场、读噪方差和启用状态。每份检测材料包含 `id,setup,firstTick,rows,scans,truth`，一台相机的输入为 `camera,exposure,rows`。每行有编码计数 `tick`、原始计数数组 `counts` 和可选遮挡列 `hidden`。有明确人工标注时，可提供命名响应类型、真值矩形和最小交并比。

横向第 x 格为 [x,x+1)，纵向第 y 格为 [firstTick+y×stride,firstTick+(y+1)×stride)。区域、子窗和标注的右端和下端均不包含。原始一行使用与输出步长相同的固定曝光足迹，按相机纵向偏移定位。相机和响应配置按标识排序，原始行按计数排序，重复计数拒绝。相机贡献位按标定的相机顺序分配。

### 多卷段检测（换卷）

试验台换卷后会把编码计数归零，旧卷末尾的补传线也可能晚到。一次检测可通过 `POST /reel-runs` 登记按生产次序排列的多个卷段，请求体顶层字段为 `id,setup,segments,scans,truth`：

- `segments[]`：每个卷段声明 `id,order,firstTick,rows`。`order` 是唯一的生产次序，与数组录入顺序无关；录入可以乱序，规范化与指纹只认 `order`。每段的计数范围是半开区间 `[firstTick, firstTick+rows×stride)`。
- `scans[]`：相机读数为 `segment,camera,exposure,rows`。`segment` 是强制段标识；缺少段标识、指向未登记卷段、或 `tick` 落在该段计数范围之外的读数一律拒绝，不会自动归到最近的卷。同一卷段内同一相机的重复计数拒绝；不同卷段允许出现相同的计数。
- `truth[]`：人工标注为 `segment,id,filter,x,y,minimumOverlap`，坐标使用所在卷段自己的局部网格。

每个卷段独立完成投影、融合、背景、卷积与连通区域，再按生产次序拼接成整次检测的全局网格。因此：相机偏移使曝光足迹越过本段末边时，伸出部分在本段边界截断，不会投到下一卷；断带两侧即使报告中相邻且同为强响应，也是两个独立缺陷，跨段样本不进入同一卷积窗口，弱响应也不会接到另一卷的强种子上。区域标识带卷段前缀（如 `Bright-RollA-27`），同一计数在不同卷段的子窗与真值可分别引用。

报告的 `segments` 给出每段的生产次序、全局行偏移、局部行数与计数范围；`seams` 给出每个断带的全局行号与下一卷首计数。`tile` 子窗可横跨相邻两卷，逐格返回 `segment,localRow,tick`，并在 `seams` 中重复指出落在窗口内的断带。封存的多卷段报告使用独立算子版本 `optical-reel-v1`，与旧单段报告分表保存。

## 计算

1. 标定强度为 (原始计数−暗场)/((平场−暗场)×曝光)。读出上下限处的计数、遮挡及停用各保留独立原因位。无效计数不参与计算。
2. 按横向与纵向相交比例把原始足迹投影到统一网格。每格按可用交叠质量平均，覆盖权重是累加后截为 1 的质量。重叠曝光不会被解释为精确的几何并集。
3. 同一光路按相机可信度、覆盖率与逆方差融合，单相机权重有限制。两光路均达到覆盖门限时先比较强度差，再在允许范围内等权平均。两路冲突将该格标为无法判定，只余一路时使用该路。
4. 逐行排除当前格，从相邻有效格做两端裁剪的背景估计。有效邻居不足时为未知，背景估计的行内波动加入残差方差。
5. 卷积沿两轴对有效支持质量、信号和方差矩计算，核权重非负且归一化。按亮暗极性得到标准化响应。中心不可用或支持质量低的点不进入连通区域。方差传播近似地视源样本、重叠投影后的网格和背景估计为独立，标准化响应是比较量。
6. 每个弱阈值的四连通区域须含强阈值种子。报告保存行跨度，真值匹配按这些跨度计算交并比，并确定最大数量的一对一对应。当标注少于半数格可观察时单独列为未知。未匹配的区域供人员复核，单独列示。

网格最多 131072 格，单次查询最多 4096 格。子窗以 `null` 表达未知测量，0 始终是可出现的读数。原因位按 1、2、4、8、16、32、64、128、256 分别表示停用、遮挡、读数太低、饱和、足迹空缺、覆盖不足、双路冲突、背景不足、卷积不可用。位可组合。在其他数据足够时，可用的结果也可能携带一个被剔除来源的原因。

## 报告与复查

SQLite 保存规范化标定、原始计数及报告的 SHA-256 指纹。同一标识同一输入可重试，同一标识输入变化返回冲突。复查重放计算并比对报告指纹。重新标定时使用新标识，在同一原始线扫和物理网格上与原标定比较。报告显示每个阶段失去支持的格数、共同有效格中的数值变化、区域重合与真值状态变化。候选标定不会覆盖原记录。区域之间的复查匹配按初始区域顺序择取最大且仍可用的交并比，适合定位变化。真值一对一则使用增广路径。单段（`runs`，算子 `optical-strip-v1`）与多卷段（`reel_runs`，算子 `optical-reel-v1`）分表封存；旧版单段库升级到当前库版本时只新增卷段表，已封存的单段报告继续按原坐标与指纹重放。

- `POST /setups` 登记标定，`GET /setups/{id}` 读取。
- `POST /runs` 执行单段检测，`GET /runs/{id}` 读取封存报告。
- `GET /setups/{id}/runs?after={id}&limit=20` 逐页查找单段片段。
- `GET /runs/{id}/replay` 验证并重放。
- `GET /runs/{id}/tile?stage=consensus&left=0&top=0&width=2&height=2` 查看指定阶段已观察和无法判定的格。
- `GET /runs/{id}/evidence?filter=Bright&region=Bright-39` 查看区域中每台相机是否有读数、参与共识的位置和光路差。
- `POST /runs/{id}/diagnostics` 接收 `window,biasLimit,minimumPairs,minimumRun,dispersionFloor`。行列偏差以两路都可用的直接差值作中位数，长段报告保留原编码位置；窗口边界内合并同类且相机来源相同的区间。
- `POST /runs/{id}/compare` 接收 `candidate,limits`。限值对象包含 `intensityTolerance,responseTolerance,maximumCoverageLoss,maximumChangedFraction,minimumRegionOverlap`。
- `POST /reel-runs` 执行一次多卷段检测，`GET /reel-runs/{id}` 读取封存报告，`GET /reel-runs/{id}/replay` 重放核对指纹。
- `GET /setups/{id}/reel-runs?after={id}&limit=20` 逐页查找多卷段检测。
- `GET /reel-runs/{id}/tile?stage=...` 跨卷段子窗，逐格带 `segment,localRow,tick` 并返回窗口内断带。
- `GET /reel-runs/{id}/evidence?filter=Bright&region=Bright-RollA-27` 返回区域所在卷段、局部坐标、相机参与和原计数位置。
- `POST /reel-runs/{id}/diagnostics` 与单段同参数，编码位置按每格所在卷段各自的 `firstTick` 解析。

离线命令除原有的 `inspect,setup,scan,report,replay,tile,evidence,diagnostics,compare,list` 外，新增 `reel,reel-scan,reel-report,reel-replay,reel-tile,reel-evidence`，参数形式与单段对应命令一致。
