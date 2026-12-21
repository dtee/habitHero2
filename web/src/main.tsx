import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import './index.css';
import Login from './pages/Login';
import KidHome from './pages/KidHome';
import KidEarn from './pages/KidEarn';
import KidStore from './pages/KidStore';
import KidHistory from './pages/KidHistory';
import AdminOverview from './pages/AdminOverview';
import AdminCalendar from './pages/AdminCalendar';
import AdminDevices from './pages/AdminDevices';
import AdminWhitelist from './pages/AdminWhitelist';
import AdminRules from './pages/AdminRules';
import AdminAutomation from './pages/AdminAutomation';
import AdminSettings from './pages/AdminSettings';

const root = ReactDOM.createRoot(document.getElementById('root')!);
root.render(
  <React.StrictMode>
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/" element={<KidHome />} />
        <Route path="/earn" element={<KidEarn />} />
        <Route path="/store" element={<KidStore />} />
        <Route path="/history" element={<KidHistory />} />
        <Route path="/admin" element={<AdminOverview />} />
        <Route path="/admin/calendar" element={<AdminCalendar />} />
        <Route path="/admin/devices" element={<AdminDevices />} />
        <Route path="/admin/whitelist" element={<AdminWhitelist />} />
        <Route path="/admin/rules" element={<AdminRules />} />
        <Route path="/admin/automation" element={<AdminAutomation />} />
        <Route path="/admin/settings" element={<AdminSettings />} />
        <Route path="*" element={<Navigate to="/login" replace />} />
      </Routes>
    </BrowserRouter>
  </React.StrictMode>
);
