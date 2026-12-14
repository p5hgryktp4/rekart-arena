import React from "react";

export const BrandMark: React.FC<{ size?: number }> = ({ size = 34 }) => {
  const height = Math.round((size * 22) / 28);
  return (
    <svg viewBox="0 0 28 22" width={size} height={height} fill="none">
      <path d="M5.5 20L12.5 2H26.5L19.5 20H5.5Z" fill="#0044FF" />
      <path d="M1 20L6.8 5.2H11L5.2 20H1Z" fill="#FF2612" />
      <path d="M13.8 20L18.8 7.2" stroke="#FFFFFF" strokeWidth="2.2" strokeLinecap="square" />
    </svg>
  );
};
