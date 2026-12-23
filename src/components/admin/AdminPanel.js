// src/components/admin/AdminPanel.js
import React, { useState, useEffect } from 'react';
import { collection, getDocs, setDoc, doc } from 'firebase/firestore';
import { db } from '../../services/firebase';
import { useAuth } from '../../context/AuthContext';
import toast from 'react-hot-toast';
import { useNavigate } from 'react-router-dom';

import Icon from '../shared/Icon';
export default function AdminPanel() {
  const { isAdmin } = useAuth();
  const navigate = useNavigate();
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    if (!isAdmin) { navigate('/'); return; }
    loadUsers();
  }, [isAdmin, navigate]);

  const loadUsers = async () => {
    setLoading(true);
    const snap = await getDocs(collection(db, 'users'));
    setUsers(snap.docs.map(d => ({ id: d.id, ...d.data() })));
    setLoading(false);
  };

  const setRole = async (uid, role) => {
    await setDoc(doc(db, 'users', uid), { role }, { merge: true });
    toast.success('Роль обновлена');
    await loadUsers();
  };

  if (!isAdmin) return null;

  return (
    <div className="page">
      <div className="page-header">
        <h1 className="page-title">Админ-панель</h1>
        <p className="page-subtitle">Управление пользователями</p>
      </div>

      {/* Users table */}
      <div className="card" style={{padding:0}}>
        <div style={{padding:'20px 24px 0'}}>
          <div className="section-title">
            <div className="section-title-icon"><Icon name="user" size={15} /></div>
            Пользователи ({users.length})
          </div>
        </div>
        {loading ? (
          <div className="empty-state"><div className="spinner" style={{width:28,height:28}}/></div>
        ) : (
          <div className="table-wrapper">
            <table className="table">
              <thead>
                <tr>
                  <th>Пользователь</th>
                  <th>Email</th>
                  <th>Роль</th>
                  <th>Депозит</th>
                  <th>Создан</th>
                  <th>Действия</th>
                </tr>
              </thead>
              <tbody>
                {users.map(u => (
                  <tr key={u.id}>
                    <td><span className="font-semibold">{u.displayName || '—'}</span></td>
                    <td className="text-secondary">{u.email}</td>
                    <td>
                      <span className={`badge ${u.role === 'admin' ? 'badge-purple' : u.role === 'pro' ? 'badge-gold' : u.role === 'free' ? 'badge-blue' : 'badge-blue'}`}>
                        {u.role === 'admin' ? 'Admin' : u.role === 'pro' ? 'Pro' : u.role === 'free' ? '🆓 Free' : 'User'}
                      </span>
                    </td>
                    <td>{u.depositSize ? u.depositSize.toLocaleString('ru-RU') + ' ₽' : '—'}</td>
                    <td className="text-muted text-xs">
                      {u.createdAt?.seconds
                        ? new Date(u.createdAt.seconds * 1000).toLocaleDateString('ru-RU')
                        : '—'}
                    </td>
                    <td>
                      <div className="flex gap-2" style={{flexWrap:'wrap'}}>
                        {/* Pro кнопка */}
                        {u.role !== 'pro' && u.role !== 'admin' && (
                          <button
                            style={{background:'linear-gradient(135deg,#f59e0b,#d97706)',color:'#000',fontSize:11,padding:'4px 10px',borderRadius:8,border:'none',cursor:'pointer',fontWeight:700}}
                            onClick={() => setRole(u.id, 'pro')}>
                            Дать Pro
                          </button>
                        )}
                        {u.role === 'pro' && (
                          <button className="btn btn-ghost btn-sm" style={{fontSize:11}}
                            onClick={() => setRole(u.id, 'free')}>
                            Снять Pro
                          </button>
                        )}
                        {/* Админ кнопка */}
                        {u.role !== 'admin' && (
                          <button className="btn btn-ghost btn-sm"
                            onClick={() => setRole(u.id, 'admin')}>
                            Админ
                          </button>
                        )}
                        {u.role === 'admin' && (
                          <button className="btn btn-ghost btn-sm"
                            onClick={() => setRole(u.id, 'free')}>
                            Снять права
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
