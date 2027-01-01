import { createApp } from 'vue';
import App from './App.vue';
import { rememberChatsOfDevice } from './lib/known-chats';
import './lib/theme';
import { registerServiceWorker } from './lib/service-worker';
import { router } from './router';
import './styles.css';

createApp(App).use(router).mount('#app');
registerServiceWorker();
void rememberChatsOfDevice();
