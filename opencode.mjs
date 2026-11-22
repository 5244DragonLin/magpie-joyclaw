// magpie 宿主的插件入口：只导出插件的函数本身，不放别的东西
// （OpenCode 1.x 会拒绝导出里混有非插件内容）。真正的逻辑都在 index.mjs。
export { JoyClawAuthPlugin } from "./index.mjs"
