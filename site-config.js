/*
 * 可选的看板配置。GitHub Pages 上的 <用户名>.github.io/<仓库> 会自动识别，
 * 通常留空即可。使用自定义域名时，在这里填写看板仓库（仅非敏感信息）。
 *
 * 本地开发时可指向 http://127.0.0.1:<端口> 上的 GitHub 模拟 API；
 * 生产环境请保持 apiBase 为空，令牌只会发送到 GitHub 官方 API。
 */
window.__BOARD_CONFIG__ = {
  owner: "",
  repo: "",
  dataBranch: "data",
  apiBase: ""
};
