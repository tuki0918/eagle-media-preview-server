import type { Meta, StoryObj } from "@storybook/react";
import { SearchFieldsMenu } from "./SearchFieldsMenu";
import { storyPanelClassName } from "./storyFixtures";

const meta = {
  title: "Viewer/SearchFieldsMenu",
  component: SearchFieldsMenu,
  decorators: [(Story) => <div className={storyPanelClassName}><div className="flex justify-end"><Story /></div></div>],
} satisfies Meta<typeof SearchFieldsMenu>;

export default meta;
type Story = StoryObj<typeof meta>;

export const AllFields: Story = { args: { field: null } };
export const Name: Story = { args: { field: "name" } };
export const Note: Story = { args: { field: "annotation" } };
export const Url: Story = { args: { field: "url" } };
export const DisabledInSmartFolder: Story = { args: { field: "name", disabled: true } };
