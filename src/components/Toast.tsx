import React from 'react';
import { CheckCircle2, AlertCircle, Info, X } from 'lucide-react';
import { NotificationItem } from '../types';

interface ToastProps {
  notifications: NotificationItem[];
  onClose: (id: string) => void;
}

export const Toast: React.FC<ToastProps> = ({ notifications, onClose }) => {
  return (
    <div className="toast-container">
      {notifications.map((notif) => {
        let Icon = Info;
        let className = 'toast toast-info';

        if (notif.type === 'success') {
          Icon = CheckCircle2;
          className = 'toast toast-success';
        } else if (notif.type === 'error') {
          Icon = AlertCircle;
          className = 'toast toast-error';
        }

        return (
          <div key={notif.id} className={className}>
            <Icon className="toast-icon" size={18} />
            <div className="toast-message">{notif.message}</div>
            <button className="toast-close" onClick={() => onClose(notif.id)}>
              <X size={16} />
            </button>
          </div>
        );
      })}
    </div>
  );
};
