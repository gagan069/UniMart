import React, { useState, useCallback } from 'react';
import { useToast } from '../hooks/useToast.js';
import { CartContext } from './cartContextState.js';

const INITIAL_CART_ITEMS = [
  {
    id: 'init-1',
    title: 'Calculus: Early Transcendentals (8th Ed)',
    price: 450,
    qty: 1,
    icon: 'menu_book'
  },
  {
    id: 'init-2',
    title: 'Handcrafted Ceramic Matcha Mug & Saucer',
    price: 350,
    qty: 1,
    icon: 'palette'
  }
];

const INITIAL_NOTIFICATIONS = [
  {
    id: 1,
    title: 'Swap Offer Accepted',
    desc: 'Priya K. accepted your Calculus notes exchange. Meet at Central Library 2F.',
    time: '12m ago',
    read: false,
    icon: 'verified'
  },
  {
    id: 2,
    title: 'Price Drop Alert',
    desc: 'TI-84 Plus Color Graphing Calculator dropped to ₹2,499 in Engineering Club.',
    time: '1h ago',
    read: false,
    icon: 'trending_down'
  },
  {
    id: 3,
    title: 'New Student Artisan Listing',
    desc: 'Aishwarya N. listed a Hand-Embroidered Canvas Botanical Tote Bag.',
    time: '3h ago',
    read: false,
    icon: 'palette'
  }
];

export function CartProvider({ children }) {
  const { toast: adminAlert, showToast: setAdminAlert, hideToast: hideAdminAlert } = useToast(3500);
  const [cartItems, setCartItems] = useState(INITIAL_CART_ITEMS);
  const [notifications, setNotifications] = useState(INITIAL_NOTIFICATIONS);

  const handleAddToCart = useCallback((product) => {
    if (!product) return;
    setCartItems((prevItems) => {
      const existing = prevItems.find((i) => String(i.id) === String(product.id));
      if (existing) {
        return prevItems.map((i) =>
          String(i.id) === String(product.id) ? { ...i, qty: (i.qty || 1) + 1 } : i
        );
      }
      return [
        ...prevItems,
        {
          id: product.id,
          title: product.title,
          category: product.category,
          price: product.price,
          qty: 1,
          icon: product.icon || 'shopping_bag'
        }
      ];
    });
    setAdminAlert({
      type: 'success',
      text: `Added "${product.title}" to campus cart!`
    });
  }, [setAdminAlert]);

  const handleUpdateCartQty = useCallback((id, delta) => {
    setCartItems((prev) =>
      prev
        .map((item) => {
          if (String(item.id) === String(id)) {
            const newQty = (item.qty || 1) + delta;
            return newQty > 0 ? { ...item, qty: newQty } : null;
          }
          return item;
        })
        .filter(Boolean)
    );
  }, []);

  const handleRemoveFromCart = useCallback((id) => {
    setCartItems((prev) => prev.filter((item) => String(item.id) !== String(id)));
    setAdminAlert({
      type: 'info',
      text: 'Item removed from cart.'
    });
  }, [setAdminAlert]);

  const handleCheckout = useCallback(() => {
    setCartItems((prev) => {
      if (prev.length === 0) return prev;
      setAdminAlert({
        type: 'success',
        text: 'Campus meetup order confirmed! Meetup details sent to sellers.'
      });
      return [];
    });
  }, [setAdminAlert]);

  const handleMarkAllNotificationsRead = useCallback(() => {
    setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
    setAdminAlert({
      type: 'info',
      text: 'All notifications marked as read.'
    });
  }, [setAdminAlert]);

  const handleMarkNotificationRead = useCallback((id) => {
    setNotifications((prev) =>
      prev.map((n) => (n.id === id ? { ...n, read: true } : n))
    );
  }, []);

  return (
    <CartContext.Provider
      value={{
        cartItems,
        notifications,
        adminAlert,
        setAdminAlert,
        hideAdminAlert,
        handleAddToCart,
        handleUpdateCartQty,
        handleRemoveFromCart,
        handleCheckout,
        handleMarkAllNotificationsRead,
        handleMarkNotificationRead
      }}
    >
      {children}
    </CartContext.Provider>
  );
}
