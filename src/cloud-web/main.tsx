import { createRoot } from 'react-dom/client'
import '../style.css'
import './cloudweb.css'
import { CloudWebApp } from './CloudWebApp.tsx'

createRoot(document.getElementById('root')!).render(<CloudWebApp />)
