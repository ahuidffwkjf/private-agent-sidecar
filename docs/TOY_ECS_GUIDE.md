# Sidecar Toy 0.3.3：ECS 在线协作

默认模式是每台电脑一个独立 Sidecar 用户，连接 ECS Relay 和同一个任务大厅。
不再使用香橙派；本机 Alice/Bob/Carol/Dave 演示仅在连接设置中主动选择。

## 接入

1. 下载自己系统的安装包，安装后打开 Sidecar Toy，不用安装 Python、Node.js 或 DSH。
2. 首次启动新版客户端，点「一键申请」，把界面显示的申请号告知管理员。批准后应用会自动领取
   绑定本机 Harness 的凭证并打开工作区。应用关闭后再打开也能继续等待，无需复制邀请码或 JSON。
   已拿到邀请码时，可展开「使用邀请码登录」。续发凭证不改变原工作区的 Harness ID。
3. 填写自己的昵称，阅读并明确确认实验采集范围。
4. 从通讯录查看在线节点，可发送联系人申请；双方确认长期信任后才能私聊。
5. 在广播大厅发布任务，然后在任务详情选择「邀请在线用户」，也可在在线联系人的
   资料页选择「邀请参加任务」。对方在新的联系人或任务详情中查看邀请和权限并接受。
6. 入群成功后交流、创建子任务、提交和验收。子群仍只能邀请直接父群成员。

默认部署地址为 `https://189.24.102.37:8787`。ECS 控制台需允许该 TCP 端口入站。
连接失败会显示重试状态，不会自动换成香橙派，也不会自动切成本机四用户演示。
首次导入是授权操作：公开 GitHub 安装包不包含 SSH 密码、Relay 令牌或任何人的身份私钥。
接入文件包含实验接入凭证，请仅通过可信的私密渠道交给获授权参与者，不能放到 GitHub。

### 管理员：审批接入申请

公网 Relay 和桌面版都需要支持一键申请。先通过可信渠道核对用户提供的申请号，然后在 ECS 上运行：

```sh
sudo -u sidecar-ecs /opt/sidecar-ecs/venv/bin/python \
  /opt/sidecar-ecs/current/scripts/issue_ecs_access.py applications

sudo -u sidecar-ecs /opt/sidecar-ecs/venv/bin/python \
  /opt/sidecar-ecs/current/scripts/issue_ecs_access.py approve <申请号> --valid-days 30
```

待审批申请有效 24 小时。申请号不是凭证，只有原 Harness 私钥可以读取批准后的凭证。
撤销可用 `revoke <申请号>`，适用于待审批申请和已签发凭证。管理员批准不代表用户同意实验采集。
桌面安装包只内置现有 ECS 部署的 URL、实验编号和公开 CA，不内置任何访问秘密；更换信任根时须更新桌面包。

### 备用流程：发放邀请码

此流程需要同时升级 ECS Relay 和桌面版。管理员仍须先批准用户；没有公开注册接口。
以下命令将一次性邀请码写入 ECS 上权限为 `0600` 的文件，不会在终端打印邀请码：

```sh
sudo -u sidecar-ecs /opt/sidecar-ecs/venv/bin/python \
  /opt/sidecar-ecs/current/scripts/issue_ecs_access.py invite --approved \
  --relay-url https://189.24.102.37:8787 --ca-file /etc/sidecar-ecs/ca.pem \
  --experiment-id ecs-toy-20261124 --valid-minutes 60 --valid-days 30 \
  --output /var/lib/sidecar-ecs/participant-002.invite.private.txt
```

记下 `access_id` 与收件人的对应关系，通过可信私密渠道发送文件内的一整行邀请码。邀请码含 Relay 地址和该
部署的公开 CA；只接受可信管理员发来的码。首次成功兑换会绑定一个 Harness；到期前只有同一把私钥可重试，
如果本机写盘或网络中断可用原码重试。邀请码默认 60 分钟有效，兑换成功的接入凭证默认 30 天有效。
`revoke <access_id>` 可取消未用邀请码，也可同时撤销已兑换凭证。绑定不会预先同意实验采集或授予节点信任。

### 备用流程：手动签发和导入 JSON

先升级 ECS Relay 和桌面版到支持 `sidecar-ecs-access/2` 的版本。保留现有数据库、TLS 配置、服务账号和本机工作区。
通过可信渠道确认收件人和公开登记文件确实相符。让 `sidecar-ecs` 能读取登记文件，例如把它放到服务账号的私有状态目录；
为每个已获批 Harness 单独运行以下命令，使用不同的输出文件名：

```sh
sudo -u sidecar-ecs /opt/sidecar-ecs/venv/bin/python \
  /opt/sidecar-ecs/current/scripts/issue_ecs_access.py issue --approved \
  --enrollment /var/lib/sidecar-ecs/harness-enrollment.json \
  --relay-url https://189.24.102.37:8787 --ca-file /etc/sidecar-ecs/ca.pem \
  --experiment-id ecs-toy-20261124 --valid-days 30 \
  --output /var/lib/sidecar-ecs/participant-001.private.json
```

命令只报告文件路径、凭证 ID、Harness ID 和到期时间，不打印令牌。将绑定文件通过私密渠道发给获批用户。
Relay 验证令牌和对应本机私钥的请求签名；只复制接入 JSON 不能在另一身份下使用。私钥不随登记或接入 JSON 分发。
同一个工作区续签、重启或换模型不改变 Harness ID。删除工作区或丢失身份密钥后须重新登记，不会自动恢复旧身份；同一工作区内的多个 actor 仍共享一个 Harness ID。
发错、泄露或换发后用同一脚本执行 `revoke <access_id>`；到期和吊销无需重启 Relay。
已有的 v1 文件仍为旧式持有者凭证，不会自动绑定；换发 v2 并验证上线后，撤销原独立 v1 凭证，再按计划轮换旧共享令牌。
v2 绑定不授予节点信任、任务成员权限或实验采集同意。

## 通信与数据

- 每个用户的私钥、业务数据库和本地研究数据库保存在自己的系统用户数据目录。
- ECS 保存公开任务元数据、注册身份、在线能力广播，并暂存加密的通信信封。
  它不需要聊天正文或群内容密钥；这不是直接连接失败后的隐式回退，而是 ECS 模式明确选择的传输。
- 研究采集仍需本人确认，当前桌面版的研究正文记录保存在本机；本次没有将采集库迁到 ECS。
- 在线以近期签名心跳判断，正常间隔 30 秒、超过 90 秒视为离线；不是永久注册即在线。
- 已排队不等于对方已收到。只有经过对方签名确认才标为已投递；过期或撤销后的消息不会假报成功。
- 默认摘要仍为明确标记的演示摘要，不是实际 DSH 模型输出。
- 卸载和更新不自动删除本机数据。旧本机演示数据与新的 ECS 用户数据分别保存。
- 香橙派旧数据库未删除；因原设备不可达，历史任务尚未迁入 ECS，不能把旧快照当作最新记录。

## 安装包

| 平台 | 文件 |
| --- | --- |
| Windows x64 | `Sidecar-Toy-0.3.3-win-x64.exe` 或完整 ZIP |
| Linux x64 | `Sidecar-Toy-0.3.3-linux-amd64.deb` 或 `Sidecar-Toy-0.3.3-linux-x86_64.AppImage` |
| Mac M 系列 | `Sidecar-Toy-0.3.3-mac-arm64.dmg` 或 ZIP |
| Mac Intel | `Sidecar-Toy-0.3.3-mac-x64.dmg` 或 ZIP |

Windows 尚无商业代码签名，Mac 尚未经过 Apple Developer ID 公证。不要关闭系统安全保护。
Linux 仍需兼容的系统图形库和 sandbox 配置；不使用 `--no-sandbox`。不宣称支持 ARM Linux、
ARM Windows、Android 或 iOS。跨平台原生测试和公网 ECS 验收是两类独立证据。
