# @likewater/cli

`likewater` 命令行入口：估计、分派、执行、校验、复盘、评分与评测。

## 安装

```sh
npm install -g @likewater/cli
# 或者不安装直接运行：
npx @likewater/cli --help
```

需要 Node.js >= 22.19（`@earendil-works/pi-tui` 全屏 TUI 要求）。

## 使用

```sh
likewater --help
likewater --version
likewater models list
LW_FAKE_MODEL=1 likewater run --task tasksets/core-v0/cf-sum-range/task.yaml
```

真实模型需要在仓库根目录（或当前工作目录）准备 `.env`（参考主仓库的 `.env.example`），
或直接设置对应 provider 的 `*_BASE_URL` / `*_API_KEY` 环境变量。

首次使用时若未检测到 `.env` 或模型凭据，CLI 会向 stderr 打印一条提示
（设置 `LW_NO_FIRST_RUN_CHECK=1` 可关闭）。

完整文档见主仓库 LikeWater 的 `README.md`。
