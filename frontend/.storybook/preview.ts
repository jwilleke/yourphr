import type { Preview } from "@storybook/angular";
import { applicationConfig } from "@storybook/angular";
import { setCompodocJson } from "@storybook/addon-docs/angular";
import { HttpClient, provideHttpClient } from "@angular/common/http";
import { provideRouter } from "@angular/router";
import { Chart, registerables } from "chart.js";
import docJson from "../documentation.json";
import { HTTP_CLIENT_TOKEN } from "../src/app/dependency-injection";

setCompodocJson(docJson);
Chart.register(...registerables);

const decorators = [
  applicationConfig({
    providers: [
      provideRouter([]),
      provideHttpClient(),
      {
        provide: HTTP_CLIENT_TOKEN,
        useClass: HttpClient,
      },
    ],
  }),
];

const preview: Preview = {
  parameters: {
    // SB9 removed actions.argTypesRegex; actions are inferred from argTypes / the `fn` spy.
    controls: {
      matchers: {
        color: /(background|color)$/i,
        date: /Date$/,
      },
    },
  },
  decorators: decorators
};

export default preview;
