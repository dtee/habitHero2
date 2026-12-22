import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import './index.css';
import KidHome from './pages/KidHome';
import KidEarn from './pages/KidEarn';
import KidStore from './pages/KidStore';
import AdminOverview from './pages/AdminOverview';
import AdminDevices from './pages/AdminDevices';
import AdminWhitelist from './pages/AdminWhitelist';
import AdminRules from './pages/AdminRules';
import AdminAutomation from './pages/AdminAutomation';
import AdminSettings from './pages/AdminSettings';
import AdminUsers from './pages/AdminUsers';
import MyAccounts from './pages/MyAccounts';
import AdminLayout from './components/AdminLayout';
import CalendarPage from './pages/CalendarPage';

const root = ReactDOM.createRoot(document.getElementById('root')!);
root.render(
  <React.StrictMode>
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<KidHome />} />
        <Route path="/earn" element={<KidEarn />} />
        <Route path="/store" element={<KidStore />} />
        <Route path="/history" element={<Navigate to="/calendar" replace />} />
        <Route path="/calendar" element={<CalendarPage />} />
        <Route path="/accounts" element={<MyAccounts />} />
        <Route path="/admin" element={<AdminLayout><AdminOverview /></AdminLayout>} />
        <Route path="/admin/calendar" element={<Navigate to="/calendar" replace />} />
        <Route path="/admin/devices" element={<AdminLayout><AdminDevices /></AdminLayout>} />
        <Route path="/admin/whitelist" element={<AdminLayout><AdminWhitelist /></AdminLayout>} />
        <Route path="/admin/rules" element={<AdminLayout><AdminRules /></AdminLayout>} />
        <Route path="/admin/automation" element={<AdminLayout><AdminAutomation /></AdminLayout>} />
        <Route path="/admin/settings" element={<AdminLayout><AdminSettings /></AdminLayout>} />
        <Route path="/admin/users" element={<AdminLayout><AdminUsers /></AdminLayout>} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  </React.StrictMode>
);
