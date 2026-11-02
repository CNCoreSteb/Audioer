import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './i18n'
import App from './App'
import { installGlobalErrorHandlers } from './lib/errors'

// 全局异常兜底：任何未处理的异常都会弹出提示，详情可查看完整堆栈
installGlobalErrorHandlers()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
)
