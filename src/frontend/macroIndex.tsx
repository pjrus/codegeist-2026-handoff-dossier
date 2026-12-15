import React from 'react';
import ForgeReconciler from '@forge/react';
import {
  ConfluenceContinuityMacro,
  ContinuityMacroConfig,
} from './ConfluenceContinuityMacro';

ForgeReconciler.render(
  <React.StrictMode>
    <ConfluenceContinuityMacro />
  </React.StrictMode>
);

ForgeReconciler.addConfig(<ContinuityMacroConfig />);
