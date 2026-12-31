# 小美：LX06 直连 GPT-Live（不需要电脑）

让 128 MB 内存的小爱音箱 Pro（LX06）喊一声“小美”就能和 OpenAI GPT-Live 实时语音聊天。唤醒词识别、录音、播放、联网都在音箱里完成，**家里不用开电脑**；“小爱同学”照常使用。

```
音箱（唤醒词“小美” + 直连程序） ⇄ 加密连接 ⇄ new-api 中转站（或 OpenAI） ⇄ GPT-Live
```

> 只在一台 LX06（128 MB，固件 1.94.13）上验证过：重启自动恢复；最长一通 464 秒的真实通话没有断声，但另有几通短的断过 2～5 次，原因还没查清（见“踩过的坑”）。长期运行、误唤醒率、OH2P 都没有验证。刷机有变砖和失去保修的风险。

## 和上游的区别

| | [OwnDing/open-xiaoai](https://github.com/OwnDing/open-xiaoai)（小七） | 本目录（小美） |
|---|---|---|
| 唤醒词识别 | 家里常开的电脑，音箱把麦克风声音传过去 | 音箱本机 |
| 对话 | 电脑上的语音网关 + 语音识别 + 大模型 + 合成 | GPT-Live 语音直接进、语音直接出 |
| 需要常开电脑 | 是 | 否 |
| 家电、电视、摄像头、曲库 | 支持 | **不支持**，先说“再见”再找小爱 |
| 声音去向 | 唤醒和识别在本地 | 通话期间的声音发给 OpenAI |
| 费用 | 看所用的大模型 | 约 $0.05/分钟，另加后台模型 |
| 说话中途打断 | 支持（回声消除） | 喊“小美”；AI 说话时不听其他声音 |

它们的唤醒词组件在 128 MB 的 LX06 上按官方步骤装会因内存不足被系统关掉，本目录解决的主要就是这个问题。

## 目录

| 路径 | 内容 |
|---|---|
| `speaker/` | 音箱上的直连程序（Go），本身只用标准库；`go test` 用模拟的 GPT-Live 测试 |
| `install/` | 开机脚本、唤醒词加载脚本、断网自动重启、镜像打包、模型瘦身、更新和唤醒测试工具 |
| `src/`、`test/`、`public/` | 最早的电脑中转版（Node.js），现在用来在电脑上试听：`npm run mic` |
| `prompt.txt`、`prompt-english.txt` | 聊天人设、英语课教案 |

## 安装

电脑需要 Go 1.26、Node.js 20.12 以上、`xz` 和 Git Bash。以下命令都在本目录、Git Bash 里运行。

### 1. 刷机

照 [刷机教程](../../docs/flash.md) 刷 LX06 的 `_patched` 固件。要点：

- 核对标签上的型号。LX06 要拆壳，用主板上的 Micro USB 口，数据线要能传数据。
- 刷之前先完整备份 `system0` 和 `system1`。只刷 `system0`，写完读回来比对。
- 刷完 `boot_part` 用 `boot0`；开不了机时改成 `boot1` 可回到原系统。
- 默认密码是公开的。音箱不要映射到公网，也不要接访客能用的网络。

### 2. 换成密钥登录

`ssh-keygen -t rsa -f ~/.ssh/xiaoai_lx06` 生成密钥，用默认密码登录一次，把公钥放到音箱的 `/data/etc/dropbear/authorized_keys`。固件只认只读分区里的 `/etc/dropbear/authorized_keys`，所以 `init.sh` 每次开机会把我们的文件盖上去。

之后都用这个命令：

```shell
export SPEAKER=音箱IP
sh install/ssh.sh 'uptime'
```

### 3. 取回原版 miio_helper

1.94.13 patched 固件里的 `miio_helper` 遇到大于 2^31 的设备号会发错，小米云拒绝，小爱就说“网络遇到问题”。解决办法是用自己音箱原系统（`system1` 备份）里的 `/usr/bin/miio_helper`：用 `unsquashfs` 从备份中取出，放到 `/data/open-xiaoai/miio_helper`。它是小米的文件，所以仓库里不提供。小爱正常的可以跳过。

### 4. 打包

唤醒词程序和模型来自 [open-xiaoai 唤醒词组件](../kws/README.md)的 `kws.tar.gz`，下载解压后（下面假设在 `out/kws/`）先给模型瘦身，再打成一个压缩镜像。瘦身不改识别结果，工具会自己核对：

```shell
M=out/kws/models; Z=install/slim-model
node $Z/fold.mjs $M/encoder.onnx out/encoder-fold.onnx
node $Z/slim.mjs out/encoder-fold.onnx out/encoder.onnx N
node $Z/slim.mjs $M/decoder.onnx out/decoder.onnx
node $Z/slim.mjs $M/joiner.onnx out/joiner.onnx
node install/mksquash.mjs out/kws.img 262144 kws=out/kws/kws tokens.txt=out/kws/models/tokens.txt \
  encoder.onnx=out/encoder.onnx decoder.onnx=out/decoder.onnx joiner.onnx=out/joiner.onnx
sh speaker/build.sh "$(pwd -W)/out"   # 生成 out/xiaomei.img
```

### 5. 填设置

把 `.env.example` 复制成 `.env`，填令牌和 `LIVE_URL`。走中转站的好处是可以给令牌设额度上限；中转站要支持 `/v1/live/sessions`。

默认喊“小美”后响一声“叮”，马上就可以说话。如果更想听她先应一声，可以录一句开场白代替“叮”（可选）。录音会打一通几秒的收费电话；换了 `VOICE` 要重新录：

```shell
npm install
node src/greeting.js out/greeting.pcm
```

录好后把 `out/greeting.pcm` 也传到音箱的 `/data/open-xiaoai/`；删掉它就恢复成“叮”。

### 6. 装进音箱

`/data` 只有约 13 MB，先把小米日志压到 512 KB（`init.sh` 每次开机都会这么做），再传文件：

```shell
S="sh install/ssh.sh"
$S 'mkdir -p /data/open-xiaoai/logs /data/open-xiaoai/memory; df -k /data'
for f in kws.img xiaomei.img; do $S "cat > /data/open-xiaoai/$f" < out/$f; done
for f in start-kws.sh netwatch.sh; do $S "cat > /data/open-xiaoai/$f; chmod 755 /data/open-xiaoai/$f" < install/$f; done
$S 'cat > /data/open-xiaoai/keywords.txt' < install/keywords.txt
for f in prompt.txt prompt-english.txt; do $S "cat > /data/open-xiaoai/$f" < $f; done
$S 'umask 077; cat > /data/open-xiaoai/config.env' < .env
$S 'cat > /data/init.sh; chmod 755 /data/init.sh; sync; reboot' < install/init.sh
```

大约一分钟后喊“小美”。日志在音箱的 `/tmp/xiaomei.log`。

以后只更新直连程序，不用重启：`sh install/update.sh out/xiaomei.img`。想测唤醒词：`sh install/ssh.sh 'sh -s' < install/wake-test.sh`，音箱会自己念出唤醒词并数听到几次，不会接通。

`init.sh` 会关掉小米的网络通话、设备互联和手机投放来省内存。需要它们就删掉其中的 4b 一段。

## 使用

| 想做什么 | 怎么做 |
|---|---|
| 聊天 | “小美”，“叮”一声后直接说，不用等接通；5 秒没听到你说话，或你又喊一声，她会说“我在，你说”。或“小爱同学，打开聊天” |
| 英语课 | “英语老师”，或“小爱同学，学英语” |
| 打断 | 再喊“小美” |
| 结束 | 单独说“再见”或“拜拜”，或 30 秒不说话 |

- 改设置、人设、教案：改音箱 `/data/open-xiaoai/` 里的 `config.env`、`prompt.txt`、`prompt-english.txt`，下次接通生效，不用重启。
- 换唤醒词：`keywords.txt`（拼音）和 `config.env` 的 `WAKE_WORDS` 一起改，再重启音箱，不用重新刷机。
- 英语课每次下课后，后台模型把上课记录整理成 `memory/english.md`，下次接着教。家长可以写“家长备注”，程序不会改那一节。

## 踩过的坑

**唤醒词在 128 MB 内存上装不下。** 加载模型的十几秒最吃内存，而且内存碎片多，系统凑不出连续的块，就把它关掉。做法：先停小爱的唤醒程序（`pns`），清缓存、整理内存，等模型加载完再启动小爱；程序和模型放在压缩镜像里，内存紧张时系统可以丢掉再读回；把它设成内存不足时最先被关的，保住小爱。

**通话中整台音箱卡住，像死机。** 加载前把 `min_free_kbytes` 调到 6 MB，加载完忘了调回，系统一直留着约 10 MB 不用，只能不停丢掉正在用的程序再读回来：17 分钟反复读了约 30 万页（1.2 GB），负载到 26，网络也断。加载完调回 2 MB（现在是 3 MB）后，通话时可用内存从 12～15 MB 变成稳定的 22 MB。判断方法：看 `/proc/vmstat` 的 `workingset_refault` 是不是飞涨。

**唤醒程序比模型本身大得多。** 模型数据只有约 3.4 MB，程序却占 16.5 MB：推理引擎给 4423 个计算步骤各存一份登记信息，约 9 MB。其中很多步骤只是在算形状，每次结果都一样，`install/slim-model/` 把它们提前算好，减到 1679 个，程序降到平均 13 MB，编码器比较了 41 万个数，结果完全一致。试过没用的：把权重放到外部文件、`malloc_trim`、调 malloc 阈值。

**Go 程序一启动就段错误。** Go 1.26 的加密库里有一块 32 MB 的全局变量，只在 FIPS 模式下用，但音箱会因此拒绝启动程序。`speaker/build.sh` 编译时用 `-overlay` 替换那一个文件，不改 Go 本身。

**声音一个字一个字地卡。** GPT-Live 的声音偶尔会停 0.6 秒才到。开播前先攒 0.7 秒，说话停顿时再把用掉的缓冲补回来。

**喊了没反应。** 其实听到了，只是接通要几秒且没有声音。现在“叮”一声后立刻收音，同时在后台接通；接通前说的话先存着（最多 4 秒），接通后补发。光有“叮”还不够：没注意到的人会再喊一声，所以没得到回应又喊、或 5 秒没人说话时，她会说“我在，你说”。英语课和从小爱进入的聊天仍要等接通，由她先开口。

**接通比电脑慢 2 秒。** 不是处理器慢，也不是网络慢：音箱内存小，程序闲置时代码会被系统清掉，接通时再一点点从压缩镜像读回来，光加密握手就从 0.05 秒变成 1.2 秒。做法：用 `mlock2` 把用过的代码锁在内存里（约 3 MB），开机后先热身一次，并记住服务器地址和加密会话。接通从约 2.9 秒降到约 1.1 秒（6 次在 0.7～1.8 秒），和电脑一样，剩下的是中转站和 GPT-Live 准备会话的时间。想自己量，在音箱上运行 `/tmp/xmm/xiaomei /data/open-xiaoai check`，不出声，会产生几秒费用。

**偶尔断声，还没查清。** 局域网模拟通话、电脑经中转站的真实通话、8 分钟连续 ping 都没重现。已知内存不足时会断；另外音箱每隔几秒就重设一次 IPv6 地址，IPv6 的延迟也更不稳，所以程序现在优先走 IPv4，但没有证据说它就是原因。每通电话结束时日志里有一行 🔎，写着麦克风、程序、发送、接收、喇叭哪一段停过、停了多久。

**HTTPS 全部失败。** 音箱开机时钟停在过去，证书校验不过，`init.sh` 先校时。

**重启后找不到音箱。** 路由器给它换了 IP。直连版不受影响，要登录音箱时先查新 IP，或在路由器里固定。

## 费用与安全

- 语音约 $0.05/分钟，从接通算到断开，安静时也算；后台模型和联网搜索另计。默认单次最长 15 分钟。别让两个语音助手互相聊天，它们不会自己停。
- 令牌明文存在音箱的 `config.env`（只有 root 能读）。请用设了额度上限的中转站令牌，不要放 OpenAI 官方 Key。
- 只在通话期间上传声音。通话文字只写在内存里的日志，断电就没；英语课的进度存在音箱里。

## 致谢

固件、刷机方法和唤醒词组件来自 [idootop/open-xiaoai](https://github.com/idootop/open-xiaoai) 和 [OwnDing/open-xiaoai](https://github.com/OwnDing/open-xiaoai)，MIT 许可证。本目录同样以 MIT 许可证发布。代码由 AI 辅助编写。
