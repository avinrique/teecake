import React from 'react';
import { MessageCircle } from 'lucide-react';

/** International WhatsApp number from however the owner typed it ("07…" is treated as a UK number). */
const whatsAppNumber = (phone: string): string => {
  const trimmed = phone.replace(/\(0\)/g, '').trim();
  const digits = trimmed.replace(/\D/g, '');
  if (trimmed.startsWith('+')) return digits;
  if (digits.startsWith('00')) return digits.slice(2);
  return digits.startsWith('0') ? `44${digits.slice(1)}` : digits;
};

interface OrderLinkProps {
  phone: string;
  /** Dish being ordered; leave out for a general enquiry. */
  dishName?: string;
  className?: string;
  children?: React.ReactNode;
}

/** Opens WhatsApp with a ready-written message to the bakery. The customer still presses send. */
export const OrderLink: React.FC<OrderLinkProps> = ({ phone, dishName, className = '', children }) => {
  const number = whatsAppNumber(phone || '');
  if (!number) return null;
  const message = dishName
    ? `Hello! I'd like to order "${dishName}". Could you tell me the price and availability, please?`
    : "Hello! I'd like to ask about ordering, please.";
  return (
    <a
      href={`https://wa.me/${number}?text=${encodeURIComponent(message)}`}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={dishName ? `Order ${dishName} on WhatsApp` : 'Order on WhatsApp'}
      className={`inline-flex items-center justify-center gap-1.5 font-semibold text-white bg-[#9e4c5b] hover:bg-[#853c49] transition-colors cursor-pointer ${className}`}
    >
      <MessageCircle className="w-4 h-4 shrink-0" />
      {children || 'Order on WhatsApp'}
    </a>
  );
};
