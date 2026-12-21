import React, { useEffect, useState } from 'react';
import { getDevices } from '../api';

export default function AdminDevices() {
  const [devices, setDevices] = useState<any[]>([]);

  useEffect(() => {
    getDevices().then(res => setDevices(res.devices)).catch(console.error);
  }, []);

  return (
    <div className="max-w-3xl mx-auto p-4 space-y-4">
      <h1 className="text-2xl font-bold">Device Groups</h1>

      <div className="card">
        <h2 className="text-lg font-bold mb-2">Registered Devices</h2>
        <div className="space-y-2">
          {devices.map((d) => (
            <div key={d.id} className="bg-gray-50 rounded-lg p-3 flex justify-between">
              <div>
                <p className="font-medium">{d.name}</p>
                <p className="text-xs text-gray-500">
                  Group: {d.group_name}
                  {d.mac_address && ` · MAC: ${d.mac_address}`}
                  {d.ip_address && ` · IP: ${d.ip_address}`}
                </p>
              </div>
              <span className={`text-xs px-2 py-1 rounded ${d.is_active ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-600'}`}>
                {d.is_active ? 'Active' : 'Inactive'}
              </span>
            </div>
          ))}
          {devices.length === 0 && <p className="text-sm text-gray-500">No devices registered.</p>}
        </div>
      </div>
    </div>
  );
}
