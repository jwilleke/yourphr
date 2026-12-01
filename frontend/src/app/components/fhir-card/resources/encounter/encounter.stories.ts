import type { Meta, StoryObj } from '@storybook/angular';
import {applicationConfig} from '@storybook/angular';
import {of} from 'rxjs';
import {ReferenceDisplayService, referenceLabelFromResource} from "../../../../services/reference-display.service";
import R4PatientExample1Json from "../../../../../lib/fixtures/r4/resources/patient/example1.json";
import R4ExampleFollowMyHealthJson from "../../../../../lib/fixtures/r4/resources/encounter/example-followmyhealth.json";
import {EncounterComponent} from "./encounter.component";
import {EncounterModel} from "../../../../../lib/models/resources/encounter-model";
import {fhirVersions} from "../../../../../lib/models/constants";
import R4Example1Json from "../../../../../lib/fixtures/r4/resources/encounter/example1.json";
import R4Example2Json from "../../../../../lib/fixtures/r4/resources/encounter/example2.json";
import R4Example3Json from "../../../../../lib/fixtures/r4/resources/encounter/example3.json";



// More on how to set up stories at: https://storybook.js.org/docs/angular/writing-stories/introduction
const meta: Meta<EncounterComponent> = {
  title: 'Fhir Card/Encounter',
  component: EncounterComponent,
  decorators: [
    // No API in Storybook: resolve `Patient/example` from the Patient fixture (Peter James Chalmers),
    // anything else to "" so the card shows its plain fallback label ("Practitioner record", …).
    applicationConfig({
      providers: [{
        provide: ReferenceDisplayService,
        useValue: {
          resolve: (_sourceId: string, reference: string) =>
            of(reference === 'Patient/example' ? {label: referenceLabelFromResource(R4PatientExample1Json), reference} : null),
        },
      }],
    }),
    // moduleMetadata({
    //   imports: [AppModule]
    // })
    // applicationConfig({
    //   providers: [importProvidersFrom(AppModule)],
    // }),
  ],
  tags: ['autodocs'],
  render: (args) => ({
    props: {
      backgroundColor: null,
      ...args,
    },
  }),
  argTypes: {
    displayModel: {
      control: 'object',
    },
    showDetails: {
      control: 'boolean',
    }
  },
};

export default meta;
type Story = StoryObj<EncounterComponent>;

// More on writing stories with args: https://storybook.js.org/docs/angular/writing-stories/args
const encounterDisplayModel1 =  new EncounterModel(R4Example1Json, fhirVersions.R4)
encounterDisplayModel1.source_id = '123-456-789'
encounterDisplayModel1.source_resource_id = '123-456-789'
export const R4Example1: Story = {
  args: {
    displayModel: encounterDisplayModel1
  }
};

const encounterDisplayModel2 =  new EncounterModel(R4Example2Json, fhirVersions.R4)
encounterDisplayModel2.source_id = '123-456-789'
encounterDisplayModel2.source_resource_id = '123-456-789'
export const R4Example2: Story = {
  args: {
    displayModel: encounterDisplayModel2
  }
};

const encounterDisplayModel3 =  new EncounterModel(R4Example3Json, fhirVersions.R4)
encounterDisplayModel3.source_id = '123-456-789'
encounterDisplayModel3.source_resource_id = '123-456-789'
export const R4Example3: Story = {
  args: {
    displayModel: encounterDisplayModel3
  }
};


// Veradigm/FollowMyHealth: bare Patient reference (resolved to a name), system-only class (hidden,
// #371), same-day period (one "Visit date"), identifier assigner "FollowMyHealth".
const encounterDisplayModelFmh =  new EncounterModel(R4ExampleFollowMyHealthJson, fhirVersions.R4)
encounterDisplayModelFmh.source_id = '123-456-789'
encounterDisplayModelFmh.source_resource_id = 'example-followmyhealth'
export const R4FollowMyHealth: Story = {
  args: {
    displayModel: encounterDisplayModelFmh
  }
};
