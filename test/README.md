## Test Layout

测试使用 `bun:test`，按运行区域组织，目录与 `src/` 对应：

- `test/bridge`: 适配器、审批与问答、会话恢复、终端控制、回复格式化与 hook 行为
- `test/companion`: 直接启动器、local companion、Codex 客户端与 Pi extension
- `test/core`: 会话路由、turn 协调、出站调度、待发消息与本地通道核心
- `test/daemon`: daemon 生命周期、slot 与窗口管理、控制命令、重启恢复、表情绑定
- `test/i18n`: 中英文文案键与占位符一致性
- `test/local`: local 测试通道的 driver 与 port
- `test/telegram`: Telegram 通道配置与收发
- `test/utils`: doctor、版本检查与原子文件写入
- `test/wechat`: 微信 iLink 传输、登录、转发与钉钉告警
- `test/wecom`: 企业微信通道与 driver

## Commands

- `npm test` / `bun test test`: 运行完整测试套件
- `npm run test:bridge`: 只运行 bridge 测试
- `npm run test:companion`: 只运行 companion 测试
- `npm run test:wechat`: 只运行微信测试
- `npm run test:wecom`: 只运行企业微信测试
- `npm run test:telegram`: 只运行 Telegram 测试
- `npm run test:watch`: 监听 `test/` 并持续运行

完整质量门禁见 `AGENTS.md` 与 `docs/development.md`。
