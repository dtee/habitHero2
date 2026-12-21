import React, { useEffect, useState } from 'react';
import { getWorkTypes, saveWorkType, getPackagesAdmin, savePackage } from '../api';

export default function AdminRules() {
  const [workTypes, setWorkTypes] = useState<any[]>([]);
  const [packages, setPackages] = useState<any[]>([]);
  const [message, setMessage] = useState('');

  useEffect(() => {
    getWorkTypes().then(res => setWorkTypes(res.workTypes)).catch(console.error);
    getPackagesAdmin().then(res => setPackages(res.packages)).catch(console.error);
  }, []);

  const handleSaveWorkType = async (name: string, field: string, value: any) => {
    const wt = workTypes.find(w => w.name === name);
    if (!wt) return;
    try {
      await saveWorkType({
        name,
        unitLabel: wt.unit_label,
        creditPerUnit: Number(wt.credit_per_unit),
        dailyCapUnits: wt.daily_cap_units ? Number(wt.daily_cap_units) : null,
        verificationMode: wt.verification_mode,
        automationKey: wt.automation_key,
        autoApprove: field === 'auto_approve' ? !wt.auto_approve : wt.auto_approve,
        [field === 'credit_per_unit' ? 'creditPerUnit' : field === 'daily_cap_units' ? 'dailyCapUnits' : 'autoApprove']: value,
      });
      setMessage('Saved');
      getWorkTypes().then(r => setWorkTypes(r.workTypes));
    } catch (err: any) { setMessage(err.message); }
  };

  return (
    <div className="max-w-3xl mx-auto p-4 space-y-4">
      <h1 className="text-2xl font-bold">Work & Credit Rules</h1>

      {/* Work Types */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Work Types</h2>
        <div className="space-y-2">
          {workTypes.map((wt) => (
            <div key={wt.id} className="bg-gray-50 rounded-lg p-3">
              <div className="flex justify-between items-start">
                <div className="flex-1">
                  <p className="font-medium text-sm">{wt.name}</p>
                  <p className="text-xs text-gray-500">
                    {wt.credit_per_unit} cr/{wt.unit_label}
                    {wt.daily_cap_units !== null && ` · cap ${wt.daily_cap_units}/day`}
                    {wt.automation_key && ` · auto: ${wt.automation_key}`}
                  </p>
                </div>
                <div className="flex gap-1 items-center">
                  <label className="text-xs text-gray-500 mr-1">Auto-approve</label>
                  <input
                    type="checkbox"
                    checked={wt.auto_approve}
                    onChange={() => handleSaveWorkType(wt.name, 'auto_approve', !wt.auto_approve)}
                    className="rounded"
                  />
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Access Packages */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Access Packages</h2>
        <div className="space-y-2">
          {packages.map((pkg) => (
            <div key={pkg.id} className="bg-gray-50 rounded-lg p-3 flex justify-between">
              <div>
                <p className="font-medium text-sm">{pkg.name}</p>
                <p className="text-xs text-gray-500">
                  {pkg.credit_cost} credits
                  {pkg.window_start ? ` · ${pkg.window_start.slice(0,5)}–${pkg.window_end.slice(0,5)}` : ` · ${pkg.duration_minutes} min flexible`}
                </p>
              </div>
              <span className={`text-xs px-2 py-1 rounded ${pkg.is_active ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-600'}`}>
                {pkg.is_active ? 'Active' : 'Inactive'}
              </span>
            </div>
          ))}
        </div>
      </div>

      {message && <div className="card"><p className="text-sm font-medium">{message}</p></div>}
    </div>
  );
}
