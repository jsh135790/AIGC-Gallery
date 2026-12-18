// 必须最先导入:它给库的写入装上「等 v3 数据升级跑完」的门,任何 store 写入都得排在它后面
import './lib/library/runtime'
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import router from './router'
import App from './App.vue'
import './assets/index.css'

const app = createApp(App)
app.use(createPinia())
app.use(router)
app.mount('#app')
