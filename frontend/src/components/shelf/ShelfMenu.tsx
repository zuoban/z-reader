import { Menu as MantineMenu } from '@mantine/core';
import { withMantine } from '@/components/MantineAppProvider';
import '@mantine/core/styles/Popover.layer.css';
import '@mantine/core/styles/Menu.layer.css';

export const Menu = Object.assign(withMantine(MantineMenu), MantineMenu);
